// @ts-check
// The contract probe's commands, loaded by scripts/hook-qualification/contract.mjs once the checkout's
// dependencies resolve. Usage and behaviour are described in that entry's header.
import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readStore, storePath } from '../../../src/qualification/index.js';
import { agyGroup } from '../agy-hooks.mjs';
import { activeAlarms, desktopNotifier, outsideHome, wiresHarness, wiringFiles } from './alarms.mjs';
import { runAttempt } from './attempt.mjs';
import { committedRecord, detectHarnesses, detectRunnable, preflight, PROBED, readVersion, RUNNABLE, sha256Of, which } from './host.mjs';
import { retryCause } from './attempts.mjs';
import { probeMain } from './probe.mjs';
import { promoteHarness } from './promote.mjs';
import { DEADLINE_MS } from './supervisor.mjs';
import { createProcessOps } from '../../../src/bus/proc.js';
import { recoverAlarm, watchPass } from './watch.mjs';
import { interfaces } from '../probes/cli.mjs';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The --settings items by kind. `agy=FILE` declares an agy hooks file, which only agy reads (an agy hooks file has no
 * key that tells it from another harness's file, so it is never inferred); any other item is an untyped file, a
 * Claude Code settings file or a Codex hooks file, read as before. An item whose text before its first `=` holds no
 * `/` is a declaration, and agy is the only harness declared so for now: any other name, or none, is a usage error,
 * so a mistyped declaration is never read as a path. A path with an `=` after a `/` stays untyped; a relative path
 * whose first `=` comes before any `/` is written with a leading `./`.
 * @param {string[]} items @returns {{settings: string[], agy: string[]}}
 */
export function declaredSettings(items) {
  /** @type {{settings: string[], agy: string[]}} */
  const declared = { settings: [], agy: [] };
  for (const item of items) {
    const at = item.indexOf('='), name = item.slice(0, at);
    if (at < 0 || name.includes('/')) { declared.settings.push(item); continue; }
    if (name !== 'agy') usage(`--settings ${item}: only agy=FILE is a declaration for now; write any other file untyped (a relative path whose first = comes before any / as ./${item})`);
    if (at === item.length - 1) usage('--settings agy=FILE names no file');
    declared.agy.push(item.slice(at + 1));
  }
  return declared;
}

/**
 * A guard on the Claude Code and Codex runs, never a wiring read: whether an untyped file holds relay agy hooks, in a
 * `hooks` table or as an agy group agyGroup accepts. hq's agy file passed untyped by mistake is thus refused as the
 * Claude Code file and skipped as the Codex fallback, exactly as before agy files were declared. It only ever refuses
 * or skips a file for those harnesses: agy itself reads only the files declared agy=FILE.
 * @param {string} text
 */
function misdeclaredAgyFile(text) {
  /** @type {any} */
  let hooks;
  /** @type {'settings'|'agy'} */
  let format;
  try {
    const value = JSON.parse(text);
    if (value !== null && typeof value === 'object' && Object.hasOwn(value, 'hooks')) { hooks = value.hooks; format = 'settings'; }
    else { hooks = agyGroup(text).table; format = 'agy'; }
  } catch { return false; }
  return wiresHarness(hooks, 'agy', format);
}

/**
 * The first untyped --settings file is the Claude Code hook table the selection run plans over. None, or a file whose
 * hook table wires relay hooks only for another harness (a Codex hooks.json listed first), is a usage error.
 * @param {string|undefined} file
 */
function firstIsClaudeSettings(file) {
  if (file === undefined) usage('the first untyped --settings FILE must be the Claude Code settings file the selection run plans over; only agy=FILE files were declared, which agy alone reads');
  let hooks, text = '';
  try { text = readFileSync(file, 'utf8'); hooks = JSON.parse(text).hooks; }
  catch (error) { usage(`the first --settings FILE must be the Claude Code settings file the selection run plans over; ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`); }
  if (wiresHarness(hooks, 'claude-code')) return;
  const other = wiresHarness(hooks, 'codex') ? 'codex' : misdeclaredAgyFile(text) ? 'agy' : null;
  if (other) usage(`the first --settings FILE must be the Claude Code settings file the selection run plans over; ${file} wires relay hooks for ${other}, not claude-code`);
}

/**
 * Which declared file a run's `probe` receives as --settings, from the files declared for its harness: for Claude Code
 * the first untyped file, the hook table its selection run plans over; for Codex the first readable untyped file
 * wiring relay Codex hooks, else the first readable one wiring no other harness (for example a native-only or empty
 * Codex hooks.json), else null. For agy, the files declared agy=FILE: the live agy hooks file when exactly one is
 * declared, else null (none, or several the run cannot choose between). agy's selection plans over --selection-input,
 * a saved copy, never over this file.
 * @param {string} harness @param {string[]} settings @param {{read?: (file: string) => string}} [options]
 * @returns {string|null}
 */
export function selectHarnessSettings(harness, settings, { read = (file) => readFileSync(file, 'utf8') } = {}) {
  if (harness === 'claude-code') return settings[0] ?? null;
  if (harness === 'agy') {
    const files = [...new Set(settings)];
    return files.length === 1 ? files[0] : null;
  }
  if (harness !== 'codex') return null;
  /** @type {string|null} */
  let fallback = null;
  for (const file of settings) {
    let hooks, text;
    try { text = read(file); hooks = JSON.parse(text).hooks; } catch { continue; }
    if (wiresHarness(hooks, 'codex')) return file;
    if (fallback === null && !wiresHarness(hooks, 'claude-code') && !misdeclaredAgyFile(text)) fallback = file;
  }
  return fallback;
}

/** @param {string[]} settings */
function requireCodexSettings(settings) {
  if (selectHarnessSettings('codex', settings) !== null) return;
  const details = settings.map((file) => {
    let hooks, text;
    try { text = readFileSync(file, 'utf8'); hooks = JSON.parse(text).hooks; }
    catch (error) { return `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`; }
    const other = wiresHarness(hooks, 'claude-code') ? 'claude-code' : misdeclaredAgyFile(text) ? 'agy' : null;
    return other ? `${file} wires relay hooks for ${other}, not codex` : `${file} is unusable`;
  });
  usage(`run --harness codex needs a readable Codex hooks file in --settings (${details.join('; ')})`);
}

/**
 * agy's run inputs: exactly one live agy hooks file declared `--settings agy=FILE` (the wiring drift alarms scan),
 * which agyGroup reads, and --selection-input, a saved copy of hq's agy file that agyGroup reads and that is none of
 * the declared files (it is never a wiring path, so no alarm records it and no recovery reads it).
 * @param {{settings: string[], agy: string[]}} declared @param {string} selectionInput
 */
function requireAgyInputs(declared, selectionInput) {
  const read = (/** @type {string} */ file) => readFileSync(file, 'utf8');
  const live = selectHarnessSettings('agy', declared.agy), files = [...new Set(declared.agy)];
  if (live === null) {
    usage(`run --harness agy needs exactly one --settings agy=FILE, the live agy hooks file (${files.length ? `${files.length} were declared: ${files.join(', ')}` : 'none was declared'}); `
      + 'an untyped --settings FILE is never read as agy');
  }
  try { agyGroup(read(live)); }
  catch (error) { usage(`--settings agy=${live} is not a readable agy hooks file: ${error instanceof Error ? error.message : String(error)}`); }
  try { agyGroup(read(selectionInput)); }
  catch (error) { usage(`--selection-input ${selectionInput} is not a readable agy hooks file: ${error instanceof Error ? error.message : String(error)}`); }
  const real = (/** @type {string} */ file) => { try { return realpathSync(file); } catch { return file; } };
  const same = [...declared.agy, ...declared.settings].find((file) => real(file) === real(selectionInput));
  if (same) usage(`--selection-input ${selectionInput} is the declared live settings file ${same}; pass a saved copy of it`);
}
const ROOT = join(HERE, '../..');

/**
 * --selection-input and --expect-binary-sha256 belong to agy, which needs both (for `run` and its `probe`), and
 * no other harness takes them: Claude Code and Codex plan selection over --settings and pin no binary.
 * @param {string} harness @param {string|null} selectionInput @param {string|null} expectSha256 @param {string} command
 */
function agyOnlyOptions(harness, selectionInput, expectSha256, command) {
  if (harness !== 'agy') {
    if (selectionInput !== null || expectSha256 !== null) usage(`--selection-input and --expect-binary-sha256 go with --harness agy only, not ${harness}`);
    return;
  }
  if (selectionInput === null) usage(`${command} --harness agy needs --selection-input FILE: a saved copy of hq's agy hooks file, which the selection run plans over`);
  if (expectSha256 === null) usage(`${command} --harness agy needs --expect-binary-sha256 SHA: the sha256 of the agy binary the host-use grant authorizes`);
  if (!/^[0-9a-f]{64}$/.test(expectSha256)) usage(`--expect-binary-sha256 takes 64 lowercase hex digits, not ${expectSha256}`);
}

/**
 * A run-only harness's binary from its own resolution (RUNNABLE), never PATH; a binary it refuses is a usage
 * error, so nothing runs. @param {string} harness @param {string|undefined} harnessBin @param {NodeJS.ProcessEnv} env
 */
function runnableBinary(harness, harnessBin, env) {
  try { return RUNNABLE[harness].binary({ harnessBin, env }); }
  catch (error) { return usage(`refusing to run ${harness}: ${error instanceof Error ? error.message : String(error)}`); }
}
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
 * The real host: this process's clock and pid, relay's process view, the probe command (under bwrap when `wrapped`,
 * with agy's --selection-input and --expect-binary-sha256 when given, and agy's live file as --settings agy=FILE), a
 * child environment built key by key with a scratch HOME and relay state inside the run directory, the
 * desktop notifier, each harness's wiring files (alarms.mjs wiringFiles: the untyped declared files plus every
 * recorded cutover target for Claude Code and Codex, the agy= files alone for agy), this host's name and
 * home, and the shared observations files it promotes into.
 * @param {NodeJS.ProcessEnv} env @param {{wrapped: boolean, declared: {settings: string[], agy: string[]}, manifestSets: string[], workload: string,
 *   promoteTo?: Record<string, string>, selectionInput?: string|null, expectSha256?: string|null}} options
 * @returns {import('./attempt.mjs').Host}
 */
function realHost(env, { wrapped, declared, manifestSets, workload, promoteTo = {}, selectionInput = null, expectSha256 = null }) {
  return {
    env, now: () => new Date(), pid: process.pid, processOps: createProcessOps(), deadlineMs: DEADLINE_MS, proc: '/proc', platform: process.platform,
    hostname: hostname(), outsideHome: (file) => outsideHome(file, env.HOME), promoteTo,
    command: ({ harness, mode, version, binary, runDir }) => {
      const bwrap = wrapped ? which('bwrap', env.PATH) ?? usage('bwrap is not on PATH') : null;
      const agy = harness === 'agy', selected = selectHarnessSettings(harness, agy ? declared.agy : declared.settings);
      // The probe runs in its run directory, so every path it gets is resolved against this process's directory here.
      const setPaths = (/** @type {string} */ set) => {
        const at = set.indexOf('=');
        return at < 0 ? resolve(set) : `${resolve(set.slice(0, at))}=${resolve(set.slice(at + 1))}`;
      };
      return [...(bwrap ? [bwrap, '--dev-bind', '/', '/', '--unshare-net', '--die-with-parent'] : []), process.execPath, SELF, 'probe',
        '--harness', harness, '--mode', mode, '--version', version, '--run-dir', runDir, '--harness-bin', resolve(binary), '--workload', resolve(workload),
        ...(selected !== null ? ['--settings', agy ? `agy=${resolve(selected)}` : resolve(selected)] : []),
        ...(selectionInput !== null ? ['--selection-input', resolve(selectionInput)] : []),
        ...(expectSha256 !== null ? ['--expect-binary-sha256', expectSha256] : []),
        ...manifestSets.flatMap((set) => ['--manifest-set', setPaths(set)])];
    },
    childEnv: (runDir) => ({ PATH: env.PATH ?? '/usr/bin:/bin', HOME: join(runDir, 'home'), LANG: 'C.UTF-8', RELAY_STATE_DIR: join(runDir, 'relay-state') }),
    notify: desktopNotifier(env),
    settingsFiles: (store, harness) => wiringFiles(declared, store, harness),
    readSettings: (file) => readFileSync(file, 'utf8'),
    committed: (harness) => committedRecord(ROOT, harness),
    log: (line) => { process.stdout.write(`${line}\n`); },
  };
}

/** Every harness `run`, `alarms` and `recovered` take: the probed ones, then the run-only ones. */
const RUN_HARNESSES = [...Object.keys(PROBED), ...Object.keys(RUNNABLE)];

/**
 * `deps` are the host's own functions, replaced in tests: the environment, the visible interfaces, the version
 * read, the attempt runner and the probe process's body.
 * @param {string[]} argv
 * @param {{env?: NodeJS.ProcessEnv, network?: () => string[], versionOf?: typeof readVersion, attempt?: typeof runAttempt, probe?: typeof probeMain}} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, { env = process.env, network = interfaces, versionOf = readVersion, attempt = runAttempt, probe = probeMain } = {}) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    harness: { type: 'string' }, mode: { type: 'string' }, reason: { type: 'string' }, 'reset-attempts': { type: 'boolean' }, authority: { type: 'string' },
    settings: { type: 'string', multiple: true }, 'manifest-set': { type: 'string', multiple: true }, workload: { type: 'string' }, 'harness-bin': { type: 'string' },
    all: { type: 'boolean' }, alarm: { type: 'string' }, version: { type: 'string' }, 'run-dir': { type: 'string' },
    'promote-to': { type: 'string', multiple: true }, to: { type: 'string' }, 'selection-input': { type: 'string' }, 'expect-binary-sha256': { type: 'string' },
  } });
  const declared = declaredSettings(values.settings ?? []), settings = declared.settings;
  const manifestSets = values['manifest-set'] ?? [], workload = values.workload ?? WORKLOAD;
  const selectionInput = values['selection-input'] ?? null, expectSha256 = values['expect-binary-sha256'] ?? null;
  if (values['promote-to'] && !['run', 'watch'].includes(command ?? '')) usage('--promote-to goes with run or watch; promote takes --harness and --to');
  if ((selectionInput !== null || expectSha256 !== null) && !['run', 'probe'].includes(command ?? '')) {
    usage('--selection-input and --expect-binary-sha256 go with run --harness agy only: the saved copy is never a wiring path');
  }
  const promoteTo = promoteTargets(values['promote-to'] ?? []);
  if (['run', 'probe'].includes(command ?? '') && values.harness) agyOnlyOptions(values.harness, selectionInput, expectSha256, command === 'run' ? 'run' : 'probe');
  if (command === 'probe') {
    const { harness, mode, version } = values, runDir = values['run-dir'], binary = values['harness-bin'];
    if (!harness || !mode || !version || !runDir || !binary) usage('probe needs --harness, --mode, --version, --run-dir and --harness-bin');
    const agy = harness === 'agy', own = agy ? declared.agy : settings;
    if ((agy ? settings : declared.agy).length) usage(`probe --harness ${harness} takes its --settings as ${agy ? 'agy=FILE' : 'an untyped FILE'}`);
    if (own.length > 1) usage('probe takes at most one --settings FILE, the hook table the selection run plans over');
    return probe({ harness, mode, version, runDir, binary, settings: own[0] ?? null, selectionInput, expectSha256, manifestSets, workload });
  }
  if (['run', 'watch', 'recovered'].includes(command ?? '') && !(values.settings ?? []).length) {
    usage(`${command} needs at least one --settings FILE: every harness settings file on this host whose hook table may wire a relay route`);
  }
  if (command === 'watch' || (command === 'run' && values.harness === 'claude-code')) firstIsClaudeSettings(settings[0]);
  if (command === 'run') {
    const { harness, mode, reason } = values;
    if (!harness || !mode || !reason) usage('run needs --harness, --mode and --reason');
    const probed = PROBED[/** @type {keyof typeof PROBED} */ (harness)], runnable = RUNNABLE[harness];
    if (!probed && !runnable) usage(`the probe runs ${RUN_HARNESSES.join(', ')}, not ${harness}`);
    const modes = (probed ?? runnable).modes;
    if (!modes.includes(mode)) usage(`${harness} is probed in ${modes.join(' and ')} mode, not ${mode}`);
    if (Boolean(values['reset-attempts']) !== Boolean(values.authority)) usage('--reset-attempts needs --authority "<who approved, when, where>" (fresh authority beyond the standing grant), and --authority goes only with it');
    if (harness === 'codex') requireCodexSettings(settings);
    if (harness === 'agy') requireAgyInputs(declared, /** @type {string} */ (selectionInput));
    const visible = network();
    if (visible.length !== 1 || visible[0] !== 'lo') usage(`refusing to run: interfaces ${visible.join(', ')} are visible; start run under bwrap --dev-bind / / --unshare-net --die-with-parent`);
    const binary = probed ? values['harness-bin'] ?? which(probed.command, env.PATH) ?? usage(`${probed.command} is not on PATH; pass --harness-bin`) : runnableBinary(harness, values['harness-bin'], env);
    // The granted binary's bytes, checked before anything runs it: a mismatch reserves no attempt.
    if (expectSha256 !== null) {
      const found = sha256Of(binary);
      if (found !== expectSha256) usage(`refusing to run: ${binary} has sha256 ${found}, not the granted --expect-binary-sha256 ${expectSha256}; nothing was run and no attempt was reserved`);
    }
    const found = versionOf(binary, env.PATH);
    if ('error' in found) usage(`cannot read the ${harness} version: ${found.error}`);
    const version = /** @type {{version: string}} */ (found).version;
    const host = realHost(env, { wrapped: false, declared, manifestSets, workload, promoteTo, selectionInput, expectSha256 });
    const cause = values.authority ? null : retryCause(await readStore(storePath(harness, env), harness), version, mode);
    const result = await attempt(host, { harness, version, mode, binary, by: `manual: ${reason}`,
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
    const host = realHost(env, { wrapped: true, declared, manifestSets, workload, promoteTo });
    const pass = await watchPass(host, { detect: () => detectHarnesses(env),
      preflight: ({ harness, mode, binary, cause }) => preflight({ harness, mode, binary, path: env.PATH, checkout: ROOT, wrapped: true, cause }) });
    if (pass.skipped) host.log(`skipped: ${pass.skipped}`);
    return 0;
  }
  if (command === 'alarms') {
    for (const harness of RUN_HARNESSES) {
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
    const result = await promoteHarness(realHost(env, { wrapped: false, declared, manifestSets, workload }), { harness, target: to });
    process.stdout.write(result.promoted ? `promoted: ${harness}: ${result.added} added, ${result.total} in ${to}\n` : `refused: ${harness}: ${result.cause}\n`);
    return result.promoted ? 0 : 1;
  }
  if (command === 'recovered') {
    if (!values.alarm) usage('recovered needs --alarm ID');
    const host = realHost(env, { wrapped: true, declared, manifestSets, workload });
    const check = await recoverAlarm(host, { id: values.alarm, detect: () => [...detectHarnesses(env), ...detectRunnable(env)] });
    process.stdout.write(`${check.recovered ? 'cleared' : 'refused'}: ${values.alarm}: ${check.reason}\n`);
    return check.recovered ? 0 : 1;
  }
  return usage('usage: contract.mjs run|watch|promote|alarms|recovered (see the header)');
}
