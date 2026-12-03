#!/usr/bin/env node
// @ts-check
// The harness contract probe (design revision 8): observes what an installed harness version does with
// relay's hooks and records it in the host contract store, unattended. Repository-only, like the other probes.
//
//   node contract.mjs run --harness claude-code|codex --mode interactive|print --reason TEXT --settings FILE...
//       [--reset-attempts --authority "WHO, WHEN, WHERE"] [--manifest-set SET[=FIXTURE]]... [--workload FILE] [--harness-bin PATH]
//   node contract.mjs watch --settings FILE... [--manifest-set SET[=FIXTURE]]... [--workload FILE]
//   node contract.mjs alarms [--all]
//   node contract.mjs recovered --alarm ID --settings FILE...
//
// `run` refuses unless only the loopback interface is visible: start it under
// `bwrap --dev-bind / / --unshare-net --die-with-parent`. `watch`, one detection pass for the user timer,
// launches each run under that bwrap itself. Both reserve the attempt in the store before launching
// (at most 2 per harness version and mode), give each run 20 minutes in its own process group, keep raw
// run directories under relay's state directory (contract-runs/, pruned after 14 days) and raise alarms.
// `--settings FILE` (repeatable, at least one) declares every harness settings file on the host whose hook
// table may wire a relay route: each harness home, including any rendered outside `relay install`. Drift
// alarms scan exactly these plus the store's cutover targets (and, on recovery, the files the alarm named).
// The first is the Claude Code settings file whose hook table the installer's bindings are planned over for
// the selection run. Each `--manifest-set` names the benchmark's timed inputs.
// The `probe` subcommand is the reserved run's own process and is not run by hand.
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readStore, storePath } from '../../src/qualification/index.js';
import { activeAlarms, desktopNotifier, wiresHarness } from './contract/alarms.mjs';
import { runAttempt } from './contract/attempt.mjs';
import { committedRecord, detectHarnesses, preflight, PROBED, readVersion, which } from './contract/host.mjs';
import { retryCause } from './contract/attempts.mjs';
import { probeMain } from './contract/probe.mjs';
import { DEADLINE_MS } from './contract/supervisor.mjs';
import { createProcessOps } from '../../src/bus/proc.js';
import { recoverAlarm, watchPass } from './contract/watch.mjs';
import { interfaces } from './probes/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The first --settings file is the Claude Code hook table the selection run plans over. A file whose hook
 * table wires relay hooks only for another harness (a Codex hooks.json listed first) is a usage error.
 * @param {string} file
 */
function firstIsClaudeSettings(file) {
  let hooks;
  try { hooks = JSON.parse(readFileSync(file, 'utf8')).hooks; }
  catch (error) { usage(`the first --settings FILE must be the Claude Code settings file the selection run plans over; ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`); }
  if (wiresHarness(hooks, 'claude-code')) return;
  const other = ['codex', 'agy'].find((harness) => wiresHarness(hooks, harness));
  if (other) usage(`the first --settings FILE must be the Claude Code settings file the selection run plans over; ${file} wires relay hooks for ${other}, not claude-code`);
}
const ROOT = join(HERE, '../..');
const SELF = fileURLToPath(import.meta.url);
const WORKLOAD = join(HERE, 'workload.json');
class Usage extends Error {}
const usage = (/** @type {string} */ message) => { throw new Usage(message); };

/**
 * The real host: this process's clock and pid, relay's process view, the probe command (under bwrap when `wrapped`), a
 * child environment built key by key with a scratch HOME and relay state inside the run directory, the
 * desktop notifier, and the declared settings files plus every recorded cutover target.
 * @param {NodeJS.ProcessEnv} env @param {{wrapped: boolean, settings: string[], manifestSets: string[], workload: string}} options
 * @returns {import('./contract/attempt.mjs').Host}
 */
function realHost(env, { wrapped, settings, manifestSets, workload }) {
  return {
    env, now: () => new Date(), pid: process.pid, processOps: createProcessOps(), deadlineMs: DEADLINE_MS, proc: '/proc', platform: process.platform,
    command: ({ harness, mode, version, binary, runDir }) => {
      const bwrap = wrapped ? which('bwrap', env.PATH) ?? usage('bwrap is not on PATH') : null;
      return [...(bwrap ? [bwrap, '--dev-bind', '/', '/', '--unshare-net', '--die-with-parent'] : []), process.execPath, SELF, 'probe',
        '--harness', harness, '--mode', mode, '--version', version, '--run-dir', runDir, '--harness-bin', binary, '--workload', workload,
        ...(harness === 'claude-code' ? ['--settings', settings[0]] : []),
        ...manifestSets.flatMap((set) => ['--manifest-set', set])];
    },
    childEnv: (runDir) => ({ PATH: env.PATH ?? '/usr/bin:/bin', HOME: join(runDir, 'home'), LANG: 'C.UTF-8', RELAY_STATE_DIR: join(runDir, 'relay-state') }),
    notify: desktopNotifier(env),
    settingsFiles: (store) => [...settings, ...store.cutovers.map((cutover) => cutover.target)],
    readSettings: (file) => readFileSync(file, 'utf8'),
    committed: (harness) => committedRecord(ROOT, harness),
    log: (line) => { process.stdout.write(`${line}\n`); },
  };
}

/** @param {string[]} argv */
async function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    harness: { type: 'string' }, mode: { type: 'string' }, reason: { type: 'string' }, 'reset-attempts': { type: 'boolean' }, authority: { type: 'string' },
    settings: { type: 'string', multiple: true }, 'manifest-set': { type: 'string', multiple: true }, workload: { type: 'string' }, 'harness-bin': { type: 'string' },
    all: { type: 'boolean' }, alarm: { type: 'string' }, version: { type: 'string' }, 'run-dir': { type: 'string' },
  } });
  const env = process.env, settings = values.settings ?? [], manifestSets = values['manifest-set'] ?? [], workload = values.workload ?? WORKLOAD;
  if (command === 'probe') {
    const { harness, mode, version } = values, runDir = values['run-dir'], binary = values['harness-bin'];
    if (!harness || !mode || !version || !runDir || !binary) usage('probe needs --harness, --mode, --version, --run-dir and --harness-bin');
    if (settings.length > 1) usage('probe takes at most one --settings FILE, the hook table the selection run plans over');
    return probeMain({ harness, mode, version, runDir, binary, settings: settings[0] ?? null, manifestSets, workload });
  }
  if (['run', 'watch', 'recovered'].includes(command ?? '') && !settings.length) {
    usage(`${command} needs at least one --settings FILE: every harness settings file on this host whose hook table may wire a relay route`);
  }
  if (command === 'watch' || (command === 'run' && values.harness === 'claude-code')) firstIsClaudeSettings(settings[0]);
  if (command === 'run') {
    const { harness, mode, reason } = values;
    if (!harness || !mode || !reason) usage('run needs --harness, --mode and --reason');
    const probed = PROBED[/** @type {keyof typeof PROBED} */ (harness)] ?? usage(`the probe runs ${Object.keys(PROBED).join(' and ')}, not ${harness}`);
    if (!probed.modes.includes(mode)) usage(`${harness} is probed in ${probed.modes.join(' and ')} mode, not ${mode}`);
    if (Boolean(values['reset-attempts']) !== Boolean(values.authority)) usage('--reset-attempts needs --authority "<who approved, when, where>" (fresh authority beyond the standing grant), and --authority goes only with it');
    const visible = interfaces();
    if (visible.length !== 1 || visible[0] !== 'lo') usage(`refusing to run: interfaces ${visible.join(', ')} are visible; start run under bwrap --dev-bind / / --unshare-net --die-with-parent`);
    const binary = values['harness-bin'] ?? which(probed.command, env.PATH) ?? usage(`${probed.command} is not on PATH; pass --harness-bin`);
    const found = readVersion(binary, env.PATH);
    if ('error' in found) usage(`cannot read the ${harness} version: ${found.error}`);
    const version = /** @type {{version: string}} */ (found).version;
    const host = realHost(env, { wrapped: false, settings, manifestSets, workload });
    const cause = values.authority ? null : retryCause(await readStore(storePath(harness, env), harness), version, mode);
    const result = await runAttempt(host, { harness, version, mode, binary, by: `manual: ${reason}`,
      preflight: preflight({ harness, mode, binary, path: env.PATH, checkout: ROOT, wrapped: false, cause }), reset: values.authority ? { authority: values.authority } : null });
    if (result.attempt === null) {
      process.stdout.write(`refused: ${harness} ${version} ${mode}: ${result.reason}. A run beyond the cap needs --reset-attempts --authority "<who approved, when, where>".\n`);
      return 1;
    }
    return result.outcome === 'completed' ? 0 : 1;
  }
  if (command === 'watch') {
    const host = realHost(env, { wrapped: true, settings, manifestSets, workload });
    const pass = await watchPass(host, { detect: () => detectHarnesses(env),
      preflight: ({ harness, mode, binary, cause }) => preflight({ harness, mode, binary, path: env.PATH, checkout: ROOT, wrapped: true, cause }) });
    if (pass.skipped) host.log(`skipped: ${pass.skipped}`);
    return 0;
  }
  if (command === 'alarms') {
    for (const harness of Object.keys(PROBED)) {
      const store = await readStore(storePath(harness, env), harness);
      for (const alarm of values.all ? /** @type {import('./contract/alarms.mjs').Alarm[]} */ (store.alarms) : activeAlarms(store)) {
        process.stdout.write(`${alarm.id}${alarm.cleared ? ` (cleared ${alarm.cleared.at}: ${alarm.cleared.reason})` : ''}\n${alarm.text}\n\n`);
      }
    }
    return 0;
  }
  if (command === 'recovered') {
    if (!values.alarm) usage('recovered needs --alarm ID');
    const host = realHost(env, { wrapped: true, settings, manifestSets, workload });
    const check = await recoverAlarm(host, { id: values.alarm, detect: () => detectHarnesses(env) });
    process.stdout.write(`${check.recovered ? 'cleared' : 'refused'}: ${values.alarm}: ${check.reason}\n`);
    return check.recovered ? 0 : 1;
  }
  return usage('usage: contract.mjs run|watch|alarms|recovered (see the header)');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (error) => { process.stderr.write(`contract.mjs: ${error instanceof Error ? error.message : error}\n`); process.exitCode = 2; });
}
