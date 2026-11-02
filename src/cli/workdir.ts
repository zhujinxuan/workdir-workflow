#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  isAtOrUnder,
  isUnderArchiveRoot,
  loadConfig,
  resolveDefaultRoot,
  resolveRoot,
  type WorkdirConfig,
} from '../core/config.ts';
import { runImport } from '../core/import.ts';
import { migrateWorkdir } from '../core/migrate.ts';
import {
  addStep,
  addTag,
  adoptWorkdir,
  createWorkdir,
  findGitCheckout,
  rmTag,
  setArchived,
  setStepStatus,
  setTitle,
  supersede,
  updateIo,
} from '../core/mutate.ts';
import { parseDag } from '../core/parse.ts';
import { DAG_FILENAME, StepStatusSchema } from '../core/schema.ts';
import { touch } from '../core/touch.ts';
import { projectFor } from '../server/scanner.ts';

interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      _.push(a);
    }
  }
  return { _, flags };
}

/** Walk up from `from` until a directory containing workdir-dag.yaml is found. */
function findWorkdirUp(from: string): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, DAG_FILENAME))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no workdir-dag.yaml found at or above ${from}`);
    dir = parent;
  }
}

/** Resolve the workdir target: explicit --workdir path wins, else walk up from cwd. */
function resolveWorkdir(flags: Args['flags']): string {
  return typeof flags.workdir === 'string' ? resolve(flags.workdir) : findWorkdirUp(process.cwd());
}

/** Archive-root gate: every mutation command refuses a workdir inside an
 *  archive root unless --branch-coupled is passed (read-only posture, CLI-enforced). */
function guardArchiveRoot(cfg: WorkdirConfig, flags: Args['flags'], workdirDir: string): void {
  const root = isUnderArchiveRoot(cfg, workdirDir);
  if (root !== undefined && flags['branch-coupled'] !== true) {
    throw new Error(
      `refusing to mutate: ${workdirDir} is inside archive root ${root} — pass --branch-coupled to override`,
    );
  }
}

const USAGE = `workdir — machine-managed workdir mutations (workdir-dag.yaml is never hand-edited)

  workdir new <case> --root <name|path> [--skill s] [--title t] [--project p] [--branch-coupled]
  workdir new <case> --project <name> [--skill s] [--title t]
      no --root: creates under the config defaultRoot at <defaultRoot>/<project>/<date>-<case>
      --branch-coupled: allow a root inside a git checkout (records a branch-coupled tag)
  workdir new-step <name> [--workdir path] [--skill s] [--description d] [--inputs a;b]
      [--from-checkout <path>] [--tools a;b]
  workdir step-status <step> <status> [--workdir path]
  workdir supersede <old-step> <new-step> [--workdir path]
  workdir io <step> [--inputs a;b] [--outputs c;d] [--adhoc e;f] [--rm x;y]
  workdir tag add|rm <tag> [--workdir path]
  workdir title <text> [--workdir path]
  workdir adopt <path> --project <name> --env-source assumed|unknown [--from-checkout <p>] [--tools a;b]
      stamp a physically-moved legacy workdir: dag rewrite to v3, top-level project,
      environment block on every step lacking one (assumed = checkout env facts
      labelled assumed; unknown = minimal marker)
  workdir archive [--off] [--workdir path]
  workdir import <src-workdir> <src-step> [--into <step>] [--paths a;b] [--note <text>] [--workdir target]
      hard copy into <step>/imported/<src-workdir>/<src-step>/ (default paths: source outputs/;
      default target: --into > step-00-raw > the single step); --note <text> annotates every edge written
  workdir migrate [--workdir path] | migrate --all [--root name|path]
  workdir status [--workdir path]        print parsed dag summary as JSON

  Mutating a workdir inside an archive root (config archiveRoots) requires --branch-coupled.
`;

async function main(): Promise<void> {
  const { _, flags } = parseArgs(process.argv.slice(2));
  const cmd = _[0];
  const cfg = loadConfig();

  if (cmd === 'new') {
    const caseName = _[1];
    if (!caseName) throw new Error('usage: workdir new <case> --root <name|path> [--project p] | workdir new <case> --project <name>');
    let rootDir: string;
    let project: string | undefined;
    const usingDefault = typeof flags.root !== 'string';
    if (usingDefault) {
      const def = resolveDefaultRoot(cfg);
      if (def === undefined) {
        throw new Error('no --root given and workdir.config.json has no "defaultRoot" entry — add "defaultRoot": "<roots entry name>" or pass --root');
      }
      const proj = flags.project;
      if (typeof proj !== 'string' || !proj) {
        throw new Error(`--project <name> is required when creating under the default root (${def})`);
      }
      rootDir = join(def, proj);
      project = proj;
    } else {
      rootDir = resolveRoot(cfg, flags.root);
      project = typeof flags.project === 'string' && flags.project ? flags.project : undefined;
    }

    // Branch-coupling gate: a root inside a git checkout couples the workdir to a
    // branch — refuse unless the root is the configured default (at or under it).
    const checkout = findGitCheckout(rootDir);
    if (checkout && flags['branch-coupled'] !== true) {
      const def = resolveDefaultRoot(cfg);
      if (def === undefined || !isAtOrUnder(def, rootDir)) {
        throw new Error(
          `refusing to create in a git checkout: ${rootDir} is inside ${checkout} and not the configured default root`
          + (def ? ` (${def})` : ' (workdir.config.json has no "defaultRoot")')
          + ' — pass --branch-coupled to create anyway',
        );
      }
    }

    if (usingDefault && !existsSync(rootDir)) {
      process.stderr.write(`note: project dir created: ${rootDir}\n`);
    }
    const { dirName } = createWorkdir(rootDir, caseName, {
      skill: typeof flags.skill === 'string' ? flags.skill : undefined,
      title: typeof flags.title === 'string' ? flags.title : undefined,
      project,
      tags: flags['branch-coupled'] === true ? ['branch-coupled'] : undefined,
    });
    await touch(cfg.port, dirName, 'workdir-created');
    console.log(JSON.stringify({ ok: true, workdir: dirName, dir: join(rootDir, dirName), project: project ?? null }));
    return;
  }

  if (cmd === 'new-step') {
    const name = _[1];
    if (!name) throw new Error('usage: workdir new-step <name> [--workdir path] [--from-checkout <path>] [--tools a;b]');
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    const inputs = typeof flags.inputs === 'string' ? flags.inputs.split(';').filter(Boolean) : undefined;
    const { stepId } = addStep(workdirDir, name, {
      skill: typeof flags.skill === 'string' ? flags.skill : undefined,
      description: typeof flags.description === 'string' ? flags.description : undefined,
      inputs,
      fromCheckout: typeof flags['from-checkout'] === 'string' ? flags['from-checkout'] : undefined,
      tools: typeof flags.tools === 'string' ? flags.tools.split(';').filter(Boolean) : undefined,
    });
    await touch(cfg.port, basename(workdirDir), 'step-created', { step: stepId });
    console.log(JSON.stringify({ ok: true, step: stepId, workdir: basename(workdirDir) }));
    return;
  }

  if (cmd === 'adopt') {
    const path = _[1];
    if (!path) throw new Error('usage: workdir adopt <path> --project <name> --env-source assumed|unknown [--from-checkout <path>] [--tools a;b]');
    const project = typeof flags.project === 'string' ? flags.project : '';
    if (!project) throw new Error('adopt: --project <name> is required');
    const envSource = flags['env-source'];
    if (envSource !== 'assumed' && envSource !== 'unknown') {
      throw new Error('adopt: --env-source assumed|unknown is required');
    }
    const workdirDir = resolve(path);
    if (!existsSync(join(workdirDir, DAG_FILENAME))) throw new Error(`adopt: no workdir-dag.yaml found in ${workdirDir}`);
    guardArchiveRoot(cfg, flags, workdirDir);
    const res = adoptWorkdir(workdirDir, project, envSource, {
      fromCheckout: typeof flags['from-checkout'] === 'string' ? flags['from-checkout'] : undefined,
      tools: typeof flags.tools === 'string' ? flags.tools.split(';').filter(Boolean) : undefined,
    });
    await touch(cfg.port, basename(workdirDir), 'adopted', { detail: project });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), project: res.project, envSource, stamped: res.stamped }));
    return;
  }

  if (cmd === 'import') {
    const srcArg = _[1];
    const srcStep = _[2];
    if (!srcArg || !srcStep) throw new Error('usage: workdir import <src-workdir> <src-step> [--into <step>] [--paths a;b] [--workdir target]');
    const target = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, target);
    const res = await runImport(cfg, srcArg, srcStep, target, {
      into: typeof flags.into === 'string' ? flags.into : undefined,
      paths: typeof flags.paths === 'string' ? flags.paths.split(';').filter(Boolean) : undefined,
      note: typeof flags.note === 'string' ? flags.note : undefined,
    });
    console.log(JSON.stringify({
      ok: true,
      workdir: basename(target),
      source: res.source,
      sourceStep: res.sourceStep,
      step: res.step,
      files: res.files.length,
    }));
    return;
  }

  if (cmd === 'step-status') {
    const stepId = _[1];
    const statusRaw = _[2];
    if (!stepId || !statusRaw) throw new Error('usage: workdir step-status <step> <status>');
    const parsed = StepStatusSchema.safeParse(statusRaw);
    if (!parsed.success) throw new Error(`invalid step status: ${statusRaw}`);
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    const res = setStepStatus(workdirDir, stepId, parsed.data);
    await touch(cfg.port, basename(workdirDir), 'step-status', { step: stepId, detail: parsed.data });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), ...res }));
    return;
  }

  if (cmd === 'supersede') {
    const oldStep = _[1];
    const newStep = _[2];
    if (!oldStep || !newStep) throw new Error('usage: workdir supersede <old-step> <new-step>');
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    const res = supersede(workdirDir, oldStep, newStep);
    await touch(cfg.port, basename(workdirDir), 'superseded', { step: oldStep, detail: newStep });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), ...res }));
    return;
  }

  if (cmd === 'io') {
    const stepId = _[1];
    if (!stepId) throw new Error('usage: workdir io <step> [--inputs a;b] [--outputs c;d] [--adhoc e;f] [--rm x;y]');
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    const split = (v: string | boolean | undefined) =>
      typeof v === 'string' ? v.split(';').filter(Boolean) : undefined;
    const res = updateIo(workdirDir, stepId, {
      inputs: split(flags.inputs),
      outputs: split(flags.outputs),
      adhoc: split(flags.adhoc),
      rm: split(flags.rm),
    });
    await touch(cfg.port, basename(workdirDir), 'io-changed', { step: stepId });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), ...res }));
    return;
  }

  if (cmd === 'tag') {
    const sub = _[1];
    const tag = _[2];
    if ((sub !== 'add' && sub !== 'rm') || !tag) throw new Error('usage: workdir tag add|rm <tag>');
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    if (sub === 'add') addTag(workdirDir, tag);
    else rmTag(workdirDir, tag);
    await touch(cfg.port, basename(workdirDir), 'tags-changed', { detail: `${sub}:${tag}` });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), action: sub, tag }));
    return;
  }

  if (cmd === 'title') {
    if (_.length < 2) throw new Error('usage: workdir title <text>');
    const text = _.slice(1).join(' ');
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    setTitle(workdirDir, text);
    await touch(cfg.port, basename(workdirDir), 'title-changed', { detail: text });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), title: text }));
    return;
  }

  if (cmd === 'archive') {
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    const archived = flags.off ? false : true;
    setArchived(workdirDir, archived);
    await touch(cfg.port, basename(workdirDir), 'archived-changed', { detail: String(archived) });
    console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), archived }));
    return;
  }

  if (cmd === 'migrate') {
    if (flags.all) {
      const rootDirs = typeof flags.root === 'string' ? [resolveRoot(cfg, flags.root)] : Object.values(cfg.roots);
      const results: ReturnType<typeof migrateWorkdir>[] = [];
      for (const root of rootDirs) {
        if (!existsSync(root)) continue;
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const wd = join(root, entry.name);
          if (!existsSync(join(wd, DAG_FILENAME))) continue;
          const res = migrateWorkdir(wd);
          if (res.migrated) await touch(cfg.port, res.workdir, 'rescanned');
          results.push(res);
        }
      }
      console.log(JSON.stringify({ ok: true, migrated: results.filter((r) => r.migrated).length, results }, null, 2));
      return;
    }
    const workdirDir = resolveWorkdir(flags);
    guardArchiveRoot(cfg, flags, workdirDir);
    const res = migrateWorkdir(workdirDir);
    if (res.migrated) await touch(cfg.port, res.workdir, 'rescanned');
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === 'status') {
    const workdirDir = resolveWorkdir(flags);
    const parsed = parseDag(readFileSync(join(workdirDir, DAG_FILENAME), 'utf8'), basename(workdirDir));
    // Compact per-step v3 summaries: environment (source + repo basename + branch +
    // short commit) and import provenance (edge count + edges). Absent on legacy steps.
    const steps = parsed.dag?.steps.map((s) => ({
      id: s.id,
      status: s.status,
      ...(s.environment ? {
        environment: {
          source: s.environment.source,
          ...(s.environment.repo ? { repo: basename(s.environment.repo) } : {}),
          ...(s.environment.branch ? { branch: s.environment.branch } : {}),
          ...(s.environment.commit ? { commit: s.environment.commit.slice(0, 7) } : {}),
        },
      } : {}),
      ...(s.imported_from && s.imported_from.length > 0 ? {
        imported_from: {
          count: s.imported_from.length,
          edges: s.imported_from.map((e) => ({ workdir: e.workdir, step: e.step, path: e.path })),
        },
      } : {}),
    })) ?? [];
    const project = projectFor(workdirDir, parsed, cfg);
    console.log(JSON.stringify({
      workdir: basename(workdirDir),
      ...(project !== undefined ? { project } : {}),
      format: parsed.format,
      drift: parsed.drift,
      notes: parsed.notes,
      tags: parsed.dag?.tags ?? [],
      steps,
    }, null, 2));
    return;
  }

  process.stderr.write(USAGE);
  process.exitCode = cmd ? 1 : 0;
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: (e as Error).message }));
  process.exit(1);
});
