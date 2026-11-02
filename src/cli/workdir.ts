#!/usr/bin/env bun
/**
 * The `workdir` CLI entrypoint (spec §8): composition only. Every command
 * family is registered beside its core module:
 *
 *   creation    → workdir `new`                    (src/core/v4.ts)
 *   axes        → axis new/list/show               (src/core/v4.ts, intakes)
 *   steps       → step new/show/status/io/supersede (src/core/v4.ts, handoffs)
 *   results     → result publish/show/select/supersede (src/core/results.ts)
 *   intakes     → intake add/show/pin/follow/refresh (src/core/intakes.ts)
 *   reviews     → review new/show/intake/resolve   (src/core/reviews.ts)
 *   delivery    → integrate + delivery target/show/deliver (src/core/delivery.ts)
 *   maintenance → import, convert, recover         (import/convert/recover)
 *   diagnosis   → doctor, status                   (src/core/doctor.ts)
 *   metadata    → title/tag/archive                (src/core/v4.ts)
 *   legacy      → new-step/step-status/supersede/io/adopt (src/core/mutate.ts)
 *
 * Shared plumbing (workdir resolution, gates, the output/exit contract) lives
 * in src/cli/shared.ts; human/JSON renderers in src/cli/render.ts.
 */
import { CommanderError, Command } from 'commander';
import { loadConfig, type WorkdirConfig } from '../core/config.ts';
import { NonCommitError } from '../core/lock.ts';
import { ConvertRefusedError } from '../core/convert.ts';
import { UsageRefusedError } from '../core/contract.ts';
import { CorruptStateError } from '../core/doctor.ts';
import { registerCreationCommands } from './creation.ts';
import { registerAxisCommands } from './axes.ts';
import { registerStepCommands } from './steps.ts';
import { registerResultCommands } from './results.ts';
import { registerIntakeCommands } from './intakes.ts';
import { registerReviewCommands } from './reviews.ts';
import { registerDeliveryCommands } from './delivery.ts';
import { registerMaintenanceCommands } from './maintenance.ts';
import { registerDiagnosisCommands } from './diagnosis.ts';
import { registerMetadataCommands } from './metadata.ts';
import { registerLegacyCommands } from './legacy.ts';
import { handleParseError, holderSummary } from './shared.ts';

function buildProgram(cfg: WorkdirConfig): Command {
  const program = new Command();
  program
    .name('workdir')
    .description('machine-managed workdir mutations (workdir-dag.yaml is never hand-edited)')
    // Positional options: options after a subcommand token belong to that
    // subcommand, never to the parent's own parsing. Without this, a group
    // that declares --workdir/--json (like `recover`) would consume the
    // child invocation's options before they reach the child.
    .enablePositionalOptions()
    .exitOverride((err) => {
      throw err;
    })
    .configureOutput({
      // Commander's own `error: …` lines are dropped: the contract handler owns
      // failure output (human stderr line, or the single JSON doc under --json).
      writeErr: (str) => {
        if (!str.startsWith('error:')) process.stderr.write(str);
      },
    })
    .addHelpText(
      'after',
      '\nExit codes: 0 committed/ok · 1 doctor/managed-gate/verification blocker (no commit) · 2 usage/selection refusal · 3 lock timeout/source drift/stale precondition (not committed) · 4 filesystem/platform/internal error.\n'
        + 'Mutating a workdir inside an archive root (config archiveRoots) requires --branch-coupled.',
    );

  registerCreationCommands(program, cfg);
  registerAxisCommands(program, cfg);
  registerStepCommands(program, cfg);
  registerResultCommands(program, cfg);
  registerIntakeCommands(program, cfg);
  registerReviewCommands(program, cfg);
  registerDeliveryCommands(program, cfg);
  registerMaintenanceCommands(program, cfg);
  registerDiagnosisCommands(program, cfg);
  registerMetadataCommands(program, cfg);
  registerLegacyCommands(program, cfg);
  return program;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const program = buildProgram(cfg);
  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    if (e instanceof CommanderError) {
      handleParseError(e);
      return;
    }
    throw e;
  }
}

main().catch((e) => {
  // Validation refusals (spec exit 2): nothing written, structured JSON on stdout.
  if (e instanceof ConvertRefusedError || e instanceof UsageRefusedError) {
    console.log(JSON.stringify({ ok: false, committed: false, reason: 'refused', error: e.message }, null, 2));
    process.exitCode = 2;
    return;
  }
  // Corrupt/unreadable workflow state (spec exit 4) — e.g. `status`/`doctor`
  // on a v4 root that fails strict parsing: one structured JSON document on
  // stdout under --json, a human line otherwise.
  if (e instanceof CorruptStateError) {
    const doc = { ok: false, committed: false, reason: 'corrupt-state', error: e.message };
    if (process.argv.includes('--json')) console.log(JSON.stringify(doc, null, 2));
    else process.stderr.write(`error: ${e.message}\n`);
    process.exitCode = 4;
    return;
  }
  // Domain non-commits (spec exit 3): exactly one structured JSON document on
  // stdout, never a false success and never a partial commit.
  if (e instanceof NonCommitError) {
    console.log(JSON.stringify({
      ok: false,
      committed: false,
      reason: e.reason,
      error: e.message,
      ...(e.holder !== null ? { holder: holderSummary(e.holder) } : {}),
    }, null, 2));
    process.exitCode = 3;
    return;
  }
  // Uncaught plain errors are the retained old-writer island's historical
  // surface (adopt/new-step/step-status/supersede/io and the legacy archive
  // gate): exit 1 with one JSON document on stderr — kept verbatim per
  // ADR-0008; v4-surface commands map their own failures through failV4.
  console.error(JSON.stringify({ ok: false, error: (e as Error).message }));
  process.exitCode = 1;
});
