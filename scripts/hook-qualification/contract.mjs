#!/usr/bin/env node
// @ts-check
// The harness contract probe (design revisions 8 and 9): observes what an installed harness version does with
// relay's hooks and records it in the host contract store, unattended, and on the probing host promotes those
// observations into the shared observations file other hosts admit on. Repository-only, like the other probes.
//
//   node contract.mjs run --harness claude-code|codex --mode interactive|print --reason TEXT --settings FILE...
//       [--reset-attempts --authority "WHO, WHEN, WHERE"] [--manifest-set SET[=FIXTURE]]... [--workload FILE] [--harness-bin PATH]
//       [--promote-to HARNESS=FILE]...
//   node contract.mjs run --harness agy --mode interactive|print --reason TEXT --selection-input FILE --settings agy=LIVE_AGY_FILE [--settings FILE]...
//       --manifest-set scripts/hook-qualification/agy-route-templates.json --expect-binary-sha256 SHA [--harness-bin PATH]
//       [--reset-attempts --authority "WHO, WHEN, WHERE"] [--workload FILE]
//   node contract.mjs watch --settings FILE... [--manifest-set SET[=FIXTURE]]... [--workload FILE] [--promote-to HARNESS=FILE]...
//   node contract.mjs promote --harness claude-code|codex --to FILE
//   node contract.mjs alarms [--all]
//   node contract.mjs recovered --alarm ID --settings [agy=]FILE...
//
// `run` refuses unless only the loopback interface is visible: start it under
// `bwrap --dev-bind / / --unshare-net --die-with-parent`. `watch`, one detection pass for the user timer,
// launches each run under that bwrap itself. Both reserve the attempt in the store before launching
// (at most 2 per harness version and mode), give each run 20 minutes in its own process group, keep raw
// run directories under relay's state directory (contract-runs/, pruned after 14 days) and raise alarms.
// `--settings FILE` (repeatable, at least one) declares every harness settings file on the host whose hook
// table may wire a relay route: each harness home, including any rendered outside `relay install`. An untyped
// FILE is a Claude Code settings file or a Codex hooks file; `agy=FILE` declares an agy hooks file, which has no key
// that tells it from another harness's file, so agy reads only files declared so (strictly, through agy-hooks.mjs
// agyGroup) and Claude Code and Codex never read them. Any other `NAME=` prefix with no `/` before its `=` is a usage
// error; write a relative path whose first `=` comes before any `/` as `./PATH`. Drift alarms scan exactly the
// files declared for their harness plus, for Claude Code and Codex, the store's cutover targets (and, on
// recovery, the files the alarm named).
// An alarm naming a file outside this host's home (one other hosts read too) clears only on that scan.
// The first untyped one is the Claude Code settings file whose hook table the installer's bindings are planned over for
// the Claude Code selection run; Codex plans over the first declared Codex hooks file (or an empty hooks
// table when `watch` has none). Each `--manifest-set` names the benchmark's timed inputs.
// `--promote-to HARNESS=FILE` (repeatable) names the shared observations file a harness's store is promoted
// into after each completed attempt and on every pass; `promote` does it once. Promotion refuses unless the
// `probing-hosts.json` beside FILE declares this host, and a failure raises an alarm that stays active until a promotion succeeds.
// agy is a run-only harness (contract/host.mjs RUNNABLE): `run`, `alarms` and `recovered` take it; `watch`, the
// timers and promotion do not. Its binary is --harness-bin, else $AGY_BIN, else ~/.local/share/agy/agy, never
// PATH (where `agy` is hq's launcher), and must be an ELF executable whose sha256 is --expect-binary-sha256 (the
// host-use grant's) before anything runs it; the probe pins it and refuses a binary replaced mid-run.
// --selection-input names a saved copy of hq's agy hooks file, which the selection run plans over; it is never a
// wiring path, so no alarm records it and no recovery reads it. Exactly one --settings agy=FILE names the live agy
// file drift alarms scan; an agy alarm names only agy= files, so `recovered` reads each it names as agy again.
// The `probe` subcommand is the reserved run's own process and is not run by hand.
//
// This entry imports Node built-ins only, so that a checkout missing its runtime dependencies (no
// `just setup`) refuses with exit 2 before any attempt is reserved, instead of failing to load.
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingDependencies } from './contract/dependencies.mjs';

const SELF = fileURLToPath(import.meta.url);
const CHECKOUT = join(dirname(SELF), '../..');

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  const missing = missingDependencies(CHECKOUT);
  if (missing.length) {
    process.stderr.write(`contract.mjs: refusing to run: the checkout ${CHECKOUT} lacks its runtime dependencies (${missing.join(', ')}); `
      + 'run `just setup` in it (`RELAY_DROPBOX_IGNORE=1 just setup` for a Dropbox-synced Linux checkout)\n');
    process.exitCode = 2;
  } else {
    const { main } = await import('./contract/command.mjs');
    main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
      (error) => { process.stderr.write(`contract.mjs: ${error instanceof Error ? error.message : error}\n`); process.exitCode = 2; });
  }
}
