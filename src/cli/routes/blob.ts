import { buildCommand, buildRouteMap } from "@stricli/core";
import { backfillManagedBlob } from "../../core/blob-backfill.ts";
import { acquireBlobUseLease } from "../../core/blob-in-use.ts";
import { localBlobCandidates } from "../../core/blob-local.ts";
import { PruneRoundProgress } from "../../core/blob-prune-round.ts";
import { BlobSourceError, describeBlobLocation, parseBlobQuery, readBlobCandidates } from "../../core/blob-read.ts";
import { requireBlobRemote } from "../../core/blob-remote.ts";
import { rustFsBlobCandidates } from "../../core/blob-shared.ts";
import { recordBlobUse } from "../../core/blob-usage.ts";
import { confirmBlobPrune, enqueueBlobBackfill, enqueueBlobPrefetch } from "../../core/blob-work.ts";
import { blobCacheWatermarks, getBlobStatus, planBlobPrune, pruneBlobs, pullBlobs, pushBlobs, resolveWorkdirsRoot } from "../../core/blobs.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import { WpkgError } from "../../core/exit.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { BlobPrunePlanSchema, BlobPruneResultSchema, BlobPruneWorkResultSchema, BlobPullResultSchema, BlobPushResultSchema, BlobStatusResultSchema } from "../../schemas/blob.ts";
import { BLOB_SOURCE_ORDER, isRustFsBlobSource, StoreBlobLocationSchema } from "../../schemas/blob-remote.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";
import { buildBlobRegisterCommand } from "./blob-register.ts";
import { previewBlob } from "./blob-preview.ts";
import { buildBlobWorkCommand, startBlobWorkInBackground } from "./blob-work.ts";

interface BlobPruneFlags extends GlobalFlags {
  readonly budget?: string | undefined;
  readonly case?: string | undefined;
  readonly plan?: boolean;
  readonly confirm?: boolean;
}

interface BlobDigestFlags extends GlobalFlags {
  readonly size?: string | undefined;
}

interface BlobBackfillFlags extends BlobDigestFlags {
  readonly enqueue: boolean;
}

interface BlobPrefetchFlags extends BlobDigestFlags {
  readonly store?: string | undefined;
}

interface BlobReadFlags extends BlobDigestFlags {
  readonly to: string;
}

const blobSizeFlag = {
  kind: "parsed", parse: (value: string) => value, optional: true,
  brief: "Expected size as an integer byte count",
} as const;
const digestPositional = {
  kind: "tuple",
  parameters: [{ brief: "Full SHA-256 (optionally prefixed by sha256:)", parse: (value: string) => value }],
} as const;

interface BlobRouteDeps {
  readonly runCommand: (
    ctx: WpkgContext,
    commandName: string,
    fn: () => Promise<CommandSuccess> | CommandSuccess,
  ) => Promise<void>;
}

export function buildBlobRoutes(deps: BlobRouteDeps) {
  const pushCommand = buildCommand<GlobalFlags, [target?: string], WpkgContext>({
    docs: {
      brief: "Push locally cached Source blobs missing on online removable HDD mirrors",
    },
    parameters: {
      flags: SHARED_GLOBAL_FLAGS,
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Optional project name or Case/Project directory path",
            parse: (val: string) => val,
            optional: true,
          },
        ],
      },
    },
    async func(this: WpkgContext, _flags: GlobalFlags, target?: string) {
      await deps.runCommand(this, "blob push", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const { advisories, ...result } = pushBlobs({
          config,
          cwd: this.cwd,
          env: this.env,
          ...(target !== undefined ? { target } : {}),
        });
        this.advisories.push(...advisories);
        return {
          data: BlobPushResultSchema.parse(result),
          humanText: `Pushed blobs (${result.scope}): scanned ${result.scannedBlobs} blob(s), copied ${result.copiedBlobs}, skipped ${result.skippedBlobs} across ${result.onlineMirrors.length} online removable HDD mirror(s) [${result.onlineMirrors.join(", ")}]`,
        };
      });
    },
  });

  const statusCommand = buildCommand<GlobalFlags, [], WpkgContext>({
    docs: { brief: "Report local Source Blob Cache usage, dehydration, and durable work observations without probing mirrors" },
    parameters: {
      flags: SHARED_GLOBAL_FLAGS,
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext) {
      await deps.runCommand(this, "blob status", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const status = getBlobStatus({
          config,
          cwd: this.cwd,
        });
        const { watermark } = status;
        const humanText = [
          `Blob Cache (${status.workdirsRoot}): ${status.localBytes} / ${status.budgetBytes} bytes (${status.utilizationPercent}%), ${status.localBlobCount} blob(s)`,
          `Cache watermarks: high ${watermark.highWaterBytes}, low ${watermark.lowWaterBytes} bytes`,
          ...(watermark.estimate === null ? [] : [
            `High-water reached: ${watermark.estimate.protectedBytes} protected bytes, up to ${watermark.estimate.potentialReclaimBytes} bytes reclaimable, up to ${watermark.estimate.potentialReadbackBytes} remote bytes to verify. Use wpkg blob prune --confirm to authorize one background round.`,
            ...watermark.estimate.advisories,
          ]),
          `Local observation at ${status.observedAt}: ${status.dehydratedPackageCount} dehydrated package(s) (${status.dehydratedFileCount} file(s))`,
          `Configured mirrors: ${status.configuredMirrorCount} (reachability and sync not checked)`,
          ...status.mirrors.map(m => `  - ${m.kind}:${m.label}`),
          `Durable work: ${status.work.length} task(s) (historical results; not current remote availability)`,
          ...status.work.map(task => {
            const target = task.target === null ? "" : ` ${task.target.origin}/${task.target.bucket}${task.target.prefix === "" ? "" : `/${task.target.prefix}`}`;
            const failure = task.error === null ? "" : `; ${task.error.code}: ${task.error.message} (${task.error.checkedAt})`;
            const retry = task.retryable ? `; retry with wpkg blob work --retry ${task.taskId}` : "";
            const result = task.result;
            if (task.kind === "prune") {
              const prefix = `  - ${task.taskId} prune: ${task.state} (${task.updatedAt})`;
              const finished = BlobPruneWorkResultSchema.safeParse(result);
              if (finished.success) {
                const round = finished.data;
                return [`${prefix}; ${round.status}, ${round.evictedBytes} bytes released, ${round.remainingBytes} remain (${round.overBudgetBytes} above target)`,
                  ...round.advisories.map(reason => `    ${reason}`)].join("\n");
              }
              const progress = PruneRoundProgress.safeParse(result);
              return progress.success
                ? `${prefix}; ${progress.data.status}, ${progress.data.cursor}/${progress.data.candidateCount} candidates considered, ${progress.data.evictedBytes} bytes released${failure}`
                : `${prefix}${failure}`;
            }
            const location = typeof result === "object" && result !== null && "location" in result
              ? StoreBlobLocationSchema.safeParse(result.location) : undefined;
            const source = task.kind === "prefetch" && location?.success ? ` from ${describeBlobLocation(location.data)}` : "";
            const last = typeof result === "object" && result !== null && "checkedAt" in result && typeof result.checkedAt === "string"
              ? `; last result${source} at ${result.checkedAt}` : "";
            return `  - ${task.taskId} ${task.kind} ${task.sha256 ?? ""}${target}: ${task.state} (${task.updatedAt})${last}${failure}${retry}`;
          }),
        ].join("\n");
        return {
          data: BlobStatusResultSchema.parse(status),
          humanText,
        };
      });
    },
  });

  const pruneCommand = buildCommand<BlobPruneFlags, [], WpkgContext>({
    docs: {
      brief: "Plan cache reclamation, confirm a background round, or manually prune to an explicit budget",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        plan: { kind: "boolean", brief: "Show a read-only local plan without testing mirrors or reclaiming bytes", optional: true },
        confirm: { kind: "boolean", brief: "Authorize one root-wide background round to the configured low-water mark", optional: true },
        budget: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Explicit manual eviction target (e.g. 10GB, 500MB, 1024B); combine with --plan to preview",
          optional: true,
        },
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Limit dehydration candidates to a specific Case directory",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext, flags: BlobPruneFlags) {
      await deps.runCommand(this, "blob prune", async () => {
        if (flags.confirm && (flags.plan || flags.budget !== undefined || flags.case !== undefined)) {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "BLOB_PRUNE_FLAG_CONFLICT",
            "--confirm is root-wide and uses the configured watermarks; do not combine it with --plan, --budget, or --case.");
        }
        const { config, configPath } = loadWpkgConfig(this.configPath, this.env);
        if (flags.confirm) {
          const root = resolveWorkdirsRoot(config, this.cwd);
          const receipt = confirmBlobPrune(root, config, this.env, this.cwd);
          if (!("taskId" in receipt)) {
            return { data: receipt, humanText: `No prune round started: ${receipt.localBytes} bytes are below the ${receipt.highWaterBytes} byte high-water mark.` };
          }
          try {
            const worker = await startBlobWorkInBackground(configPath, root, this.cwd, this.env, receipt.taskId);
            return {
              data: { ...receipt, worker },
              humanText: `${receipt.reused ? "Reusing" : "Confirmed"} prune round ${receipt.taskId} for ${root}. Use wpkg blob status to see progress.`,
            };
          } catch {
            this.advisories.push("The round was saved but its worker could not start. Resume it with wpkg blob work from the original Workdirs root.");
            return { data: { ...receipt, worker: null }, humanText: `Saved prune round ${receipt.taskId} for ${root}.` };
          }
        }
        const options = {
          config,
          cwd: this.cwd,
          env: this.env,
          ...(flags.budget !== undefined ? { budget: flags.budget } : {}),
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        };
        if (flags.plan || flags.budget === undefined) {
          const plan = planBlobPrune({ ...options, budget: flags.budget ?? `${blobCacheWatermarks(config).lowWaterBytes}B` });
          this.advisories.push(...plan.advisories);
          return {
            data: BlobPrunePlanSchema.parse(plan),
            humanText: [
              `Blob prune plan (local estimate): ${plan.initialBytes} / ${plan.budgetBytes} bytes, ${plan.protectedBytes} protected, up to ${plan.potentialReclaimBytes} bytes reclaimable; independent copy checks may read up to ${plan.potentialReadbackBytes} remote bytes.`,
              ...plan.candidates.map(candidate => `  ${candidate.sha256} ${candidate.size} bytes; score ${candidate.score} (frequency ${candidate.frequencyRank}, recency ${candidate.recencyRank})`),
            ].join("\n"),
          };
        }
        const result = await pruneBlobs(options);
        if (result.advisories.length > 0) {
          this.advisories.push(...result.advisories);
        }
        return {
          data: BlobPruneResultSchema.parse(result),
          humanText: `Blob prune (${result.status}): evicted ${result.evictedBlobs} blob(s) (${result.evictedBytes} bytes), unlinked ${result.unlinkedHardlinks} hardlink(s), remaining ${result.remainingBytes} / ${result.budgetBytes} bytes`,
        };
      });
    },
  });

  const pullCommand = buildCommand<GlobalFlags, [target: string], WpkgContext>({
    docs: {
      brief: "Rehydrate Dehydrated Source packages from online mirrors",
    },
    parameters: {
      flags: SHARED_GLOBAL_FLAGS,
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Case directory path or Package reference (<pkg_ref>)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, _flags: GlobalFlags, target: string) {
      await deps.runCommand(this, "blob pull", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = pullBlobs({
          target,
          config,
          cwd: this.cwd,
          env: this.env,
        });
        return {
          data: BlobPullResultSchema.parse(result),
          humanText: `Pulled (${result.scope}): rehydrated ${result.packages.length} package(s), pulled ${result.pulledBlobs} blob(s), linked ${result.linkedFiles} file(s) (${result.alreadyHydrated} already hydrated)`,
        };
      });
    },
  });

  const readCommand = buildCommand<BlobReadFlags, [digest: string], WpkgContext>({
    docs: { brief: "Read and verify a Source blob by digest, then publish it to a new local file" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        size: blobSizeFlag,
        to: { kind: "parsed", parse: (value: string) => value, brief: "New file to receive verified bytes (parent must exist)" },
      },
      positional: digestPositional,
    },
    async func(this: WpkgContext, flags, digest) {
      await deps.runCommand(this, "blob read", async () => {
        const query = parseBlobQuery(digest, flags.size);
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const { cwd, env } = this;
        const remote = config.blobRemote;
        async function* candidates() {
          for (const source of remote?.order ?? BLOB_SOURCE_ORDER) {
            if (isRustFsBlobSource(source)) {
              if (remote !== undefined) yield* rustFsBlobCandidates(remote, env, query, source);
            } else {
              for (const candidate of localBlobCandidates(config, query, cwd, env, source)) {
                if (candidate.location.kind !== "cache") {
                  yield candidate;
                  continue;
                }
                let lease: Disposable | undefined;
                try {
                  lease = acquireBlobUseLease(resolveWorkdirsRoot(config, cwd), cwd, new Set([query.sha256]));
                } catch (error) {
                  yield {
                    ...candidate,
                    async open() {
                      throw new BlobSourceError("unavailable", `Could not protect local blob during read: ${error instanceof Error ? error.message : String(error)}`);
                    },
                  };
                  continue;
                }
                using inUse = lease;
                yield candidate;
              }
            }
          }
        }
        const result = await readBlobCandidates(query, candidates(), {
          destination: flags.to, cwd: this.cwd,
        });
        try {
          recordBlobUse(resolveWorkdirsRoot(config, cwd), new Set([result.sha256]));
        } catch {
          // A resolved Workdirs root is not required to deliver an explicitly requested blob.
        }
        return {
          data: result,
          humanText: `Verified ${result.sha256} (${result.size} bytes) from ${describeBlobLocation(result.location)} at ${result.checkedAt}; wrote ${result.destination}.`,
        };
      });
    },
  });

  const verifyCosts = "RustFS verification requires read permission and may incur request, retrieval, and egress fees.";
  const verifyCommand = buildCommand<BlobDigestFlags, [digest: string], WpkgContext>({
    docs: {
      brief: "Read back and verify a Source blob from RustFS only (full read may incur request, retrieval, and egress fees)",
    },
    parameters: {
      flags: { ...SHARED_GLOBAL_FLAGS, size: blobSizeFlag },
      positional: digestPositional,
    },
    async func(this: WpkgContext, flags, digest) {
      await deps.runCommand(this, "blob verify", async () => {
        const query = parseBlobQuery(digest, flags.size);
        this.advisories.push(verifyCosts);
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const remote = requireBlobRemote(config.blobRemote);
        const result = await readBlobCandidates(query, rustFsBlobCandidates(remote, this.env, query));
        return {
          data: result,
          humanText: `RustFS verified ${result.sha256} (${result.size} bytes) from ${describeBlobLocation(result.location)} at ${result.checkedAt}.`,
        };
      });
    },
  });

  const previewCommand = buildCommand<BlobDigestFlags, [digest: string], WpkgContext>({
    docs: { brief: "Preview Source blob candidates and managed backfill without reading blob contents or writing" },
    parameters: {
      flags: { ...SHARED_GLOBAL_FLAGS, size: blobSizeFlag },
      positional: digestPositional,
    },
    async func(this: WpkgContext, flags, digest) {
      await deps.runCommand(this, "blob preview", () => previewBlob(this, digest, flags.size));
    },
  });

  const backfillCommand = buildCommand<BlobBackfillFlags, [digest: string], WpkgContext>({
    docs: {
      brief: "Conditionally upload a verified local Source blob to RustFS without replacing an existing object",
      fullDescription: "Backfill uses rclone and requires permissions to create and release a temporary managed lock before uploading. Use --enqueue to accept local work without network access; run blob work later.",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS, size: blobSizeFlag,
        enqueue: { kind: "boolean", default: false, brief: "Durably enqueue backfill without contacting RustFS" },
      },
      positional: digestPositional,
    },
    async func(this: WpkgContext, flags, digest) {
      await deps.runCommand(this, "blob backfill", async () => {
        const query = parseBlobQuery(digest, flags.size);
        const { config } = loadWpkgConfig(this.configPath, this.env);
        if (flags.enqueue) {
          const data = enqueueBlobBackfill(resolveWorkdirsRoot(config, this.cwd), config, this.env, query);
          return { data, humanText: `Received backfill ${data.taskId} for ${query.sha256} (${data.state}); no transfer performed by this command.` };
        }
        const data = await backfillManagedBlob(config, this.env, this.cwd, query);
        const address = `${data.sha256} at ${describeBlobLocation(data.location)} (${data.checkedAt})`;
        const text = data.status === "uploaded_unverified"
          ? `Uploaded ${address} from ${describeBlobLocation(data.source)}; not read back or verified on RustFS.`
          : data.status === "already_verified"
            ? `Verified existing RustFS object ${address}; nothing uploaded.`
            : `Skipped ${address}: ${data.reason}`;
        return { data, humanText: text };
      });
    },
  });

  const prefetchCommand = buildCommand<BlobPrefetchFlags, [digest: string], WpkgContext>({
    docs: {
      brief: "Durably enqueue a RustFS blob read without contacting the remote",
      fullDescription: "Queue the exact content-addressed SHA-256 object in the selected RustFS store (default: managedStore). Run wpkg blob work or wpkg blob work --background to verify and cache the bytes; inspect progress with wpkg blob status. Use wpkg blob read <sha256> --to <file> to obtain bytes immediately or read from registered custom paths. Use wpkg blob verify for immediate RustFS verification.",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS, size: blobSizeFlag,
        store: { kind: "parsed", parse: (value: string) => value, optional: true, brief: "Configured RustFS store alias (default: managedStore)" },
      },
      positional: digestPositional,
    },
    async func(this: WpkgContext, flags, digest) {
      await deps.runCommand(this, "blob prefetch", () => {
        const query = parseBlobQuery(digest, flags.size);
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const data = enqueueBlobPrefetch(resolveWorkdirsRoot(config, this.cwd), config, this.env, query, flags.store);
        return { data, humanText: `Received prefetch ${data.taskId} for ${query.sha256} (${data.state}); run wpkg blob work to process the queue.` };
      });
    },
  });

  return buildRouteMap({
    routes: {
      push: pushCommand,
      pull: pullCommand,
      prune: pruneCommand,
      status: statusCommand,
      read: readCommand,
      verify: verifyCommand,
      register: buildBlobRegisterCommand(deps.runCommand),
      preview: previewCommand,
      backfill: backfillCommand,
      prefetch: prefetchCommand,
      work: buildBlobWorkCommand(deps.runCommand),
    },
    docs: { brief: "Manage machine-local Source Blob Cache and configured mirrors" },
  });
}
