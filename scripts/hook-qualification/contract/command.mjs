// @ts-check
// The contract probe's commands, loaded by scripts/hook-qualification/contract.mjs once the checkout's
// dependencies resolve. Usage and behaviour are described in that entry's header.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readStore, storePath } from '../../../src/qualification/index.js';
import { activeAlarms, desktopNotifier, outsideHome, wiresHarness } from './alarms.mjs';
import { runAttempt } from './attempt.mjs';
import { committedRecord, detectHarnesses, preflight, PROBED, readVersion, which } from './host.mjs';
import { retryCause } from './attempts.mjs';
import { probeMain } from './probe.mjs';
import { promoteHarness } from './promote.mjs';
import { DEADLINE_MS } from './supervisor.mjs';
import { createProcessOps } from '../../../src/bus/proc.js';
import { recoverAlarm, watchPass } from './watch.mjs';
import { interfaces } from '../probes/cli.mjs';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');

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

/**
 * Which declared --settings file the selection run for `harness` plans over: for Claude Code the first
 * file; for Codex the first readable file wiring relay Codex hooks, else the first readable file wiring
 * no other harness (for example a native-only or empty Codex hooks.json), else null.
 * @param {string} harness @param {string[]} settings @param {{read?: (file: string) => string}} [options]
 * @returns {string|null}
 */
export function selectHarnessSettings(harness, settings, { read = (file) => readFileSync(file, 'utf8') } = {}) {
  if (harness === 'claude-code') return settings[0] ?? null;
  if (harness !== 'codex') return null;
  /** @type {string|null} */
  let fallback = null;
  for (const file of settings) {
    let hooks;
    try { hooks = JSON.parse(read(file)).hooks; } catch { continue; }
    if (wiresHarness(hooks, 'codex')) return file;
    if (fallback === null && !['claude-code', 'agy'].some((other) => wiresHarness(hooks, other))) fallback = file;
  }
  return fallback;
}

/** @param {string[]} settings */
function requireCodexSettings(settings) {
  if (selectHarnessSettings('codex', settings) !== null) return;
  const details = settings.map((file) => {
    let hooks;
    try { hooks = JSON.parse(readFileSync(file, 'utf8')).hooks; }
    catch (error) { return `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`; }
    const other = ['claude-code', 'agy'].find((harness) => wiresHarness(hooks, harness));
    return other ? `${file} wires relay hooks for ${other}, not codex` : `${file} is unusable`;
  });
  usage(`run --harness codex needs a readable Codex hooks file in --settings (${details.join('; ')})`);
}
const ROOT = join(HERE, '../..');
/** The entry the reserved run's own `probe` process is started through. */
const SELF = join(HERE, 'contract.mjs');
const WORKLOAD = join(HERE, 'workload.json');
class Usage extends Error {}
const usage = (/** @type {string} */ message) => { throw new Usage(message); };

/**
 * `--promote-to HARNESS=FILE` (repeatable): the shared observations file each probed harness promotes into.
 * @param {string[]} items @returns {Record<string, string>}
 */
function promoteTargets(items) {
  /** @type {Record<string, string>} */
  const targets = {};
  for (const item of items) {
    const at = item.indexOf('='), harness = item.slice(0, at), file = item.slice(at + 1);
    if (at < 1 || !file) usage(`--promote-to takes HARNESS=FILE, not ${JSON.stringify(item)}`);
    if (!(harness in PROBED)) usage(`--promote-to names ${harness}; the probe runs ${Object.keys(PROBED).join(' and ')}`);
    if (!isAbsolute(file)) usage(`--promote-to ${harness}=FILE needs an absolute path, not ${file}`);
    if (harness in targets) usage(`--promote-to names ${harness} twice`);
    targets[harness] = file;
  }
  return targets;
}

/**
 * The real host: this process's clock and pid, relay's process view, the probe command (under bwrap when `wrapped`), a
 * child environment built key by key with a scratch HOME and relay state inside the run directory, the
 * desktop notifier, the declared settings files plus every recorded cutover target, this host's name and
 * home, and the shared observations files it promotes into.
 * @param {NodeJS.ProcessEnv} env @param {{wrapped: boolean, settings: string[], manifestSets: string[], workload: string, promoteTo?: Record<string, string>}} options
 * @returns {import('./attempt.mjs').Host}
 */
function realHost(env, { wrapped, settings, manifestSets, workload, promoteTo = {} }) {
  return {
    env, now: () => new Date(), pid: process.pid, processOps: createProcessOps(), deadlineMs: DEADLINE_MS, proc: '/proc', platform: process.platform,
    hostname: hostname(), outsideHome: (file) => outsideHome(file, env.HOME), promoteTo,
    command: ({ harness, mode, version, binary, runDir }) => {
      const bwrap = wrapped ? which('bwrap', env.PATH) ?? usage('bwrap is not on PATH') : null;
      const selected = selectHarnessSettings(harness, settings);
      return [...(bwrap ? [bwrap, '--dev-bind', '/', '/', '--unshare-net', '--die-with-parent'] : []), process.execPath, SELF, 'probe',
        '--harness', harness, '--mode', mode, '--version', version, '--run-dir', runDir, '--harness-bin', binary, '--workload', workload,
        ...(selected !== null ? ['--settings', selected] : []),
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

/** @param {string[]} argv @returns {Promise<number>} */
export async function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    harness: { type: 'string' }, mode: { type: 'string' }, reason: { type: 'string' }, 'reset-attempts': { type: 'boolean' }, authority: { type: 'string' },
    settings: { type: 'string', multiple: true }, 'manifest-set': { type: 'string', multiple: true }, workload: { type: 'string' }, 'harness-bin': { type: 'string' },
    all: { type: 'boolean' }, alarm: { type: 'string' }, version: { type: 'string' }, 'run-dir': { type: 'string' },
    'promote-to': { type: 'string', multiple: true }, to: { type: 'string' },
  } });
  const env = process.env, settings = values.settings ?? [], manifestSets = values['manifest-set'] ?? [], workload = values.workload ?? WORKLOAD;
  if (values['promote-to'] && !['run', 'watch'].includes(command ?? '')) usage('--promote-to goes with run or watch; promote takes --harness and --to');
  const promoteTo = promoteTargets(values['promote-to'] ?? []);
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
    if (harness === 'codex') requireCodexSettings(settings);
    const visible = interfaces();
    if (visible.length !== 1 || visible[0] !== 'lo') usage(`refusing to run: interfaces ${visible.join(', ')} are visible; start run under bwrap --dev-bind / / --unshare-net --die-with-parent`);
    const binary = values['harness-bin'] ?? which(probed.command, env.PATH) ?? usage(`${probed.command} is not on PATH; pass --harness-bin`);
    const found = readVersion(binary, env.PATH);
    if ('error' in found) usage(`cannot read the ${harness} version: ${found.error}`);
    const version = /** @type {{version: string}} */ (found).version;
    const host = realHost(env, { wrapped: false, settings, manifestSets, workload, promoteTo });
    const cause = values.authority ? null : retryCause(await readStore(storePath(harness, env), harness), version, mode);
    const result = await runAttempt(host, { harness, version, mode, binary, by: `manual: ${reason}`,
      preflight: preflight({ harness, mode, binary, path: env.PATH, checkout: ROOT, wrapped: false, cause }), reset: values.authority ? { authority: values.authority } : null });
    if (result.attempt === null) {
      process.stdout.write(`refused: ${harness} ${version} ${mode}: ${result.reason}. A run beyond the cap needs --reset-attempts --authority "<who approved, when, where>".\n`);
      return 1;
    }
    const target = promoteTo[harness];
    const promoted = result.outcome === 'completed' && target ? await promoteHarness(host, { harness, target }) : null;
    return result.outcome === 'completed' && promoted?.promoted !== false ? 0 : 1;
  }
  if (command === 'watch') {
    const host = realHost(env, { wrapped: true, settings, manifestSets, workload, promoteTo });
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
  if (command === 'promote') {
    const { harness, to } = values;
    if (!harness || !to) usage('promote needs --harness and --to FILE, the shared observations file');
    if (!(harness in PROBED)) usage(`the probe runs ${Object.keys(PROBED).join(' and ')}, not ${harness}`);
    if (!isAbsolute(to)) usage(`promote --to needs an absolute path, not ${to}`);
    const result = await promoteHarness(realHost(env, { wrapped: false, settings, manifestSets, workload }), { harness, target: to });
    process.stdout.write(result.promoted ? `promoted: ${harness}: ${result.added} added, ${result.total} in ${to}\n` : `refused: ${harness}: ${result.cause}\n`);
    return result.promoted ? 0 : 1;
  }
  if (command === 'recovered') {
    if (!values.alarm) usage('recovered needs --alarm ID');
    const host = realHost(env, { wrapped: true, settings, manifestSets, workload });
    const check = await recoverAlarm(host, { id: values.alarm, detect: () => detectHarnesses(env) });
    process.stdout.write(`${check.recovered ? 'cleared' : 'refused'}: ${values.alarm}: ${check.reason}\n`);
    return check.recovered ? 0 : 1;
  }
  return usage('usage: contract.mjs run|watch|promote|alarms|recovered (see the header)');
}
