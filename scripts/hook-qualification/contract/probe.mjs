// @ts-check
// The probe a reserved attempt launches, inside a loopback-only network namespace: the routes selection
// programs judged against the installer's own bindings over the host's hook table, decode --live against
// the benchmark's timed inputs, and the live probes for the session mode. It writes block.json (the run's
// contract block) or failure.json ({cause, established}, plus {pinned, found} for a changed binary) into its
// run directory and nothing elsewhere.
// agy: selection plans over --selection-input (a saved copy of hq's agy hooks file), the bindings are the
// tooling's own (hook-settings.mjs bindingsOf), and the binary's identity is pinned: its sha256 must be the one
// --expect-binary-sha256 grants before anything runs it, it is hashed again before each launch, and the identity
// the selection run and each completed live probe recorded must be the pinned one (IdentityMismatch otherwise).
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relayCommandOf } from '../../../src/install/hooks.js';
import { QUALIFICATION_ROLES } from '../../../src/install/qualification.js';
import { compareLive, decodedOf } from '../decode.mjs';
import { bindingsOf, probeRefusal } from '../hook-settings.mjs';
import { checkoutIdentity, interfaces, runProbe } from '../probes/cli.mjs';
import { buildTimedInput } from '../run.mjs';
import { judgeRoute, runSelection } from '../selection.mjs';
import { agyConversations, judgeAgySelection, recordedBinary } from '../selection-agy.mjs';
import { contractBlock, decodeFinding, selectionFinding } from './cells.mjs';
import { HARNESS_ERROR, readVersion, sha256Of } from './host.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** The live probes each mode runs, in order. */
export const LIVE = Object.freeze(['delivery', 'stop-retry', 'outer-timeout', 'outer-kill']);
const PROBE_MODULES = { 'claude-code': '../probes/claude.mjs', codex: '../probes/codex.mjs', agy: '../probes/agy.mjs' };
/** Each harness's selection programs, run once per contract run; agy's conversation program takes no --program. */
const PROGRAMS = { 'claude-code': ['routes', 'default'], codex: ['routes'], agy: ['conversations'] };
// Claude Code -p reports a tool it does not offer, such as AskUserQuestion, as unknown.
const UNKNOWN_ASK = /(?:Unknown tool|No such tool available):?\s*"?AskUserQuestion/i;

/** A refusal or failure the probe names: written to failure.json by the caller. */
export class ProbeFailure extends Error {
  /** @param {string} cause @param {boolean} established */
  constructor(cause, established) { super(cause); this.established = established; }
}

/**
 * @typedef {{path: string, sha256: string, version: string|null}} BinaryIdentity a binary's real path, sha256 and
 *   `--version` (null where it was not run)
 */

/** @param {BinaryIdentity} identity */
const showIdentity = ({ path, sha256, version }) => `${path} sha256 ${sha256} version ${version ?? 'not read'}`;

/**
 * The binary under test is not the one pinned (or granted): it was replaced, or a run recorded another binary or
 * version. Never an unknown cell: the run stops and writes no block. Not established, so it is not retried
 * without fresh authority.
 */
export class IdentityMismatch extends ProbeFailure {
  /** @param {string} when @param {BinaryIdentity} pinned @param {BinaryIdentity|null} found */
  constructor(when, pinned, found) {
    super(`binary identity mismatch ${when}: pinned ${showIdentity(pinned)}; found ${found === null ? 'no recorded identity' : showIdentity(found)}`, false);
    this.pinned = pinned;
    this.found = found;
  }
}

/**
 * Throws IdentityMismatch unless the binary's bytes still hash to the pinned sha256. Nothing runs it here.
 * @param {BinaryIdentity} pinned @param {string} when
 */
function rehash(pinned, when) {
  const sha256 = sha256Of(pinned.path);
  if (sha256 !== pinned.sha256) throw new IdentityMismatch(when, pinned, { path: pinned.path, sha256, version: null });
}

/**
 * Throws IdentityMismatch unless the run directory's probe.json records exactly the pinned binary (path, sha256
 * and version): a run that recorded none, or another, is refused.
 * @param {BinaryIdentity} pinned @param {string} dir @param {string} when
 */
function recordedIs(pinned, dir, when) {
  let found;
  try { found = recordedBinary(dir); } catch { throw new IdentityMismatch(when, pinned, null); }
  if (found.path !== pinned.path || found.sha256 !== pinned.sha256 || found.version !== pinned.version) throw new IdentityMismatch(when, pinned, found);
}

/**
 * The routes a run observes: each installer binding with each role the delivery probe exercises on it.
 * @param {string} harness @param {{KINDS: Record<string, string>, PROBES: Record<string, any>}} module @param {{event: string}[]} bindings
 */
export function routesFor(harness, module, bindings) {
  const subscribers = module.PROBES.delivery.subscribers({ marker: 'routes' });
  return bindings.flatMap(({ event }) => {
    const kind = module.KINDS[event];
    if (kind === undefined) throw new Error(`${harness} probes name no kind for the binding ${event}`);
    return QUALIFICATION_ROLES.filter((role) => subscribers.some((/** @type {any} */ spec) => spec.role === role && spec.kinds.includes(kind))).map((role) => ({ event, role, kind }));
  });
}

/** Why a route cannot arise in this mode at all, or null. @param {string} harness @param {string} mode @param {string} event */
export function absentIn(harness, mode, event) {
  if (harness !== 'claude-code' || mode !== 'print' || !event.startsWith('Notification:')) return null;
  return `Claude Code -p shows no ${event === 'Notification:idle_prompt' ? 'idle' : 'permission'} prompt, so ${event} cannot arise in print mode`;
}

/** Whether a -p selection run reports AskUserQuestion as an unknown tool. @param {string} runDir */
function askUnknown(runDir) {
  return readdirSync(runDir).filter((file) => /^(debug|stderr|result)-\d+\.(log|json)$/.test(file)).some((file) => UNKNOWN_ASK.test(readFileSync(join(runDir, file), 'utf8')));
}

/**
 * The bindings a selection run plans over the host's hook table: the installer's, each with the matcher the host's
 * own relay group for that route has, so the planned entry replaces that group in place (one relay writer) instead
 * of appending a second. A matcher the probe cannot run (hook-settings.mjs probeRefusal, which the gap report asks
 * too) refuses the run. A Claude Code SessionStart relay hook must also be the route's only one and alone in its
 * group. Relay lines of events the installer has no binding for are left as they are.
 * @param {string} harness @param {Record<string, any>} hostHooks @param {{event: string, matcher?: string, outerMs?: number}[]} bindings
 */
export function effectiveBindings(harness, hostHooks, bindings) {
  return bindings.map((binding) => {
    const groups = hostHooks?.[binding.event.split(':', 1)[0]];
    // The installer's own reader, so the lines judged here are the ones planHooks replaces.
    const matches = (Array.isArray(groups) ? groups : []).flatMap((/** @type {any} */ group) => Array.isArray(group?.hooks)
      ? group.hooks.filter((/** @type {any} */ hook) => typeof hook?.command === 'string' && relayCommandOf(hook.command, harness)?.event === binding.event).map(() => group)
      : []);
    if (matches.length === 0) return binding;
    if (harness === 'claude-code' && binding.event === 'SessionStart') {
      if (matches.length > 1) throw new ProbeFailure('host SessionStart settings already have duplicate relay writers', true);
      if (matches[0].hooks.length !== 1) throw new ProbeFailure('host SessionStart relay hook shares its group with another hook', true);
    }
    for (const { matcher } of matches) {
      const refusal = probeRefusal({ harness, event: binding.event, matcher, candidate: { selectBindings: () => bindings } });
      if (refusal !== null) throw new ProbeFailure(`host settings: ${refusal}`, true);
    }
    return matches[0].matcher === binding.matcher ? binding : { ...binding, matcher: matches[0].matcher };
  });
}

/**
 * The selection file a harness's selection run starts from. Claude Code and Codex: the installer's own bindings
 * planned over the host's hook table, as `relay install` would write them. agy: the saved copy of hq's agy hooks
 * file itself (`settings`, from --selection-input), whose relay lines the agy selection run replaces with the
 * planned ones; relay does not install agy settings.
 * @param {{harness: string, runDir: string, settings: string|null, checkout: string, bindings: {event: string, matcher?: string, outerMs?: number}[]}} options
 */
async function selectionFile({ harness, runDir, settings, checkout, bindings }) {
  if (harness === 'agy') {
    if (settings === null) throw new ProbeFailure('the agy selection run needs --selection-input, the saved copy of hq\'s agy hooks file', true);
    return settings;
  }
  const { planHooks } = await import(pathToFileURL(join(checkout, 'src/install/hooks.js')).href);
  const installer = join(runDir, 'installer');
  mkdirSync(installer, { recursive: true, mode: 0o700 });
  const host = settings !== null && existsSync(settings) ? { hooks: JSON.parse(readFileSync(settings, 'utf8')).hooks ?? {} } : { hooks: {} };
  const plannedBindings = effectiveBindings(harness, host.hooks, bindings);
  const settingsFile = join(installer, harness === 'codex' ? 'hooks.json' : 'settings.json');
  writeFileSync(settingsFile, planHooks({ text: JSON.stringify(host, null, 2), harness, relayBin: join(checkout, 'bin/relay.js'),
    subscribersPath: join(installer, 'subscribers.json'), nodeBin: process.execPath, bindings: plannedBindings }), { mode: 0o600 });
  return settingsFile;
}

/**
 * The binary options a harness's selection run takes. @param {string} harness @param {string} binary @param {string} checkout
 * @param {() => string[]} network
 */
const binaryOptions = (harness, binary, checkout, network) => harness === 'agy' ? { harnessBin: binary, relay: checkout, network }
  : harness === 'codex' ? { codex: binary } : { claude: binary };

/**
 * Selection and decode findings for a probed harness: run the harness's selection programs (`routes` and
 * `default` for Claude Code; `routes` for Codex, both over the installer's bindings planned over the host's hook
 * table; agy's conversation program over the saved copy of hq's agy file), judge every route on the run that
 * elicits it (agy: judgeAgySelection, per conversation), and compare each route's live payloads with its timed
 * input whenever `--manifest-set` names a manifest for that harness. `runs` gives each program's run directory,
 * or the error that ended it.
 * @param {{harness: string, runDir: string, mode: string, version: string, binary: string, label: string, bindings: {event: string}[],
 *   settings: string|null, manifestSets: string[], workload: string, checkout: string, run?: typeof runSelection, network?: () => string[]}} options
 */
export async function harnessSelection({ harness, runDir, mode, version, binary, label, bindings, settings, manifestSets, workload, checkout, run = runSelection, network = interfaces }) {
  const settingsFile = await selectionFile({ harness, runDir, settings, checkout, bindings });
  /** @type {Record<string, string|{error: string}>} */
  const runs = {};
  const programs = PROGRAMS[/** @type {keyof typeof PROGRAMS} */ (harness)];
  for (const program of programs) {
    const output = join(runDir, `selection-${program}`);
    try {
      await run({ harness, settings: settingsFile, output, side: 'candidate', mode, program: ['default', 'conversations'].includes(program) ? null : program,
        ...binaryOptions(harness, binary, checkout, network) });
      runs[program] = output;
    } catch (error) { runs[program] = { error: error instanceof Error ? error.message : String(error) }; }
  }
  const runFor = (/** @type {string} */ event) => runs[harness === 'agy' ? 'conversations' : harness === 'claude-code' && event === 'SessionStart' ? 'default' : 'routes'];
  const excused = (/** @type {string} */ event) => {
    const out = runFor(event);
    if (harness === 'claude-code' && event === 'SessionStart' && mode === 'print') return ['clear'];
    return harness === 'claude-code' && event === 'PreToolUse' && mode === 'print' && typeof out === 'string' && askUnknown(out) ? ['AskUserQuestion'] : [];
  };
  /** @type {Map<string, any>} */
  const judged = new Map(), decoded = new Map();
  const agyReport = harness === 'agy' ? judgeAgy(runs.conversations) : null;
  for (const { event } of bindings) {
    const out = runFor(event);
    if (typeof out !== 'string') { judged.set(event, out); continue; }
    if (agyReport !== null) { judged.set(event, 'error' in agyReport ? agyReport : agyReport.routes[event]); continue; }
    try { judged.set(event, judgeRoute([out], { harness, route: event, version, mode, notApplicable: excused(event) }).reports[0]); }
    catch (error) { judged.set(event, { error: error instanceof Error ? error.message : String(error) }); }
  }
  const { normalizeHookEvent } = await import(pathToFileURL(join(checkout, 'src/adapters/hook-event.js')).href);
  const payloadBytes = JSON.parse(readFileSync(workload, 'utf8')).qualification.payloadBytes;
  /** @type {Map<string, {manifest: any, timed: any}[]>} Each route's timed inputs, the first the sets name for each case. */
  const inputs = new Map();
  for (const argument of manifestSets) {
    const at = argument.indexOf('='), file = resolve(at < 0 ? argument : argument.slice(0, at));
    const set = JSON.parse(readFileSync(file, 'utf8'));
    for (const manifest of set.manifests ?? [set]) {
      const held = inputs.get(manifest.event) ?? [];
      if (manifest.harness !== harness || held.some((item) => item.manifest.case === manifest.case) || !bindings.some((binding) => binding.event === manifest.event)) continue;
      try {
        const fixture = at < 0 ? resolve(dirname(file), manifest.fixture) : resolve(argument.slice(at + 1));
        const built = buildTimedInput(manifest, { fixture, payloadBytes });
        const timed = decodedOf(normalizeHookEvent(manifest.harness, manifest.event, built.input, { invokingCwd: built.cwd }));
        inputs.set(manifest.event, [...held, { manifest, timed }]);
      } catch (error) { decoded.set(manifest.event, { error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  for (const [event, timed] of inputs) {
    const out = runFor(event);
    if (decoded.has(event)) continue;
    if (typeof out !== 'string') { decoded.set(event, out); continue; }
    try { decoded.set(event, compareLive({ runDir: out, inputs: timed, version, mode, normalizeHookEvent })); }
    catch (error) { decoded.set(event, { error: error instanceof Error ? error.message : String(error) }); }
  }
  return {
    runs,
    selection: (/** @type {string} */ event) => selectionFinding(label, judged.get(event), event),
    decode: (/** @type {string} */ event) => decodeFinding(label, decoded.get(event), event, excused(event)),
  };
}

/**
 * The agy selection verdict for both routes, judged per conversation against the driver's record, or the error
 * that ended the run or the judging (each route's selection cell is then unknown).
 * @param {string|{error: string}|undefined} out @returns {{routes: Record<string, any>}|{error: string}}
 */
function judgeAgy(out) {
  if (out === undefined) return { error: 'the agy selection program did not run' };
  if (typeof out !== 'string') return out;
  try { return judgeAgySelection(out, { expected: agyConversations(out) }); }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

/**
 * The whole probe for one harness version and mode. Throws ProbeFailure for a run that cannot proceed;
 * otherwise returns the run's contract block.
 * agy needs `selectionInput` (the saved copy of hq's agy file its selection plans over; `settings`, the live file,
 * is not read here) and `expectSha256` (the sha256 the host-use grant authorizes). The binary's bytes are hashed
 * before its `--version` is first read and compared with that grant, which with the version read pins
 * {path, sha256, version}; they are hashed again before the selection launch, before each live probe's launch and
 * before the closing `--version`, and the identity the selection run and each completed live probe recorded must
 * be the pin. Any difference throws IdentityMismatch, which no probe's error handling turns into an unknown cell.
 * `versionOf`, `liveProbe`, `selectionRun` and `identityOf` are the host's readVersion, runProbe, runSelection and
 * checkoutIdentity, replaced in tests.
 * @param {{harness: string, mode: string, version: string, runDir: string, binary: string, settings: string|null, selectionInput?: string|null,
 *   expectSha256?: string|null, manifestSets: string[], workload: string, checkout?: string, network?: () => string[], now?: () => Date,
 *   versionOf?: typeof readVersion, liveProbe?: typeof runProbe, selectionRun?: typeof runSelection, identityOf?: typeof checkoutIdentity}} options
 */
export async function probeRun({ harness, mode, version, runDir, binary, settings, selectionInput = null, expectSha256 = null, manifestSets, workload, checkout = ROOT,
  network = interfaces, now = () => new Date(), versionOf = readVersion, liveProbe = runProbe, selectionRun = runSelection, identityOf = checkoutIdentity }) {
  const visible = network();
  if (visible.length !== 1 || visible[0] !== 'lo') throw new ProbeFailure(`interfaces ${visible.join(', ')} are visible; the probe runs only under bwrap --unshare-net`, true);
  const agy = harness === 'agy';
  if (agy && (selectionInput === null || expectSha256 === null)) throw new ProbeFailure('an agy probe needs --selection-input and --expect-binary-sha256', true);
  /** @type {BinaryIdentity|null} */
  const pin = agy ? { path: realpathSync(binary), sha256: /** @type {string} */ (expectSha256), version } : null;
  const read = (/** @type {string} */ when) => {
    if (pin) rehash(pin, `before the ${when === 'at start' ? 'first' : 'closing'} --version`);
    const found = versionOf(binary, process.env.PATH);
    if ('error' in found) throw new ProbeFailure(`${HARNESS_ERROR} ${when}: ${found.error}`, true);
    if (found.version !== version) throw new ProbeFailure(`${binary} is now ${found.version}, not the reserved ${version}`, false);
  };
  read('at start');
  const identity = identityOf(checkout, ['bin', 'src', 'package.json']);
  if (identity.dirty) throw new ProbeFailure(`the relay checkout ${checkout} has uncommitted runtime changes (bin, src or package.json)`, true);
  const label = `contract probe ${basename(runDir)} (relay ${identity.commit.slice(0, 12)}, ${harness} ${version} ${mode})`;
  const module = await import(PROBE_MODULES[/** @type {keyof typeof PROBE_MODULES} */ (harness)]);
  const { bindingsFor } = await import(pathToFileURL(join(checkout, 'src/install/hooks.js')).href);
  // agy's bindings are the tooling's own contract list: the candidate runtime's bindingsFor refuses agy.
  const bindings = bindingsOf(harness, { selectBindings: bindingsFor });
  if (pin) rehash(pin, 'before the selection launch');
  const findings = await harnessSelection({ harness, runDir, mode, version, binary, label, bindings, settings: agy ? selectionInput : settings, manifestSets, workload,
    checkout, run: selectionRun, network });
  if (pin && typeof findings.runs.conversations === 'string') recordedIs(pin, findings.runs.conversations, 'after the selection run');
  /** @type {Record<string, any>} */
  const probes = {};
  for (const name of LIVE) {
    const output = join(runDir, `live-${name}`);
    try {
      if (pin) rehash(pin, `before the ${name} probe's launch`);
      probes[name] = await liveProbe({ harness, probe: name, output, mode, relay: checkout, harnessBin: binary, network });
      if (pin) recordedIs(pin, output, `after the ${name} probe`);
    } catch (error) {
      if (error instanceof IdentityMismatch) throw error;
      probes[name] = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  read('at the end');
  const selectionNote = { codex: 'routes selection program', agy: 'conversations selection program over the saved agy hooks file' }[harness] ?? 'routes and default selection programs';
  return contractBlock({ harness, version, mode, platform: process.platform, relayCommit: identity.commit, at: now().toISOString(),
    note: `${label}: ${selectionNote}, decode --live over ${manifestSets.length} manifest sets, live probes ${LIVE.join(', ')}`,
    routes: routesFor(harness, module, bindings), label, probes, selection: findings.selection, decode: findings.decode,
    notApplicable: (event) => absentIn(harness, mode, event) });
}

/**
 * The probe process's own life: write block.json or failure.json, and when the process that launched it
 * dies (the reservation's owner), end its own process group rather than run on unrecorded.
 * @param {Parameters<typeof probeRun>[0]} options
 */
export async function probeMain(options) {
  const parent = process.ppid;
  const watchdog = setInterval(() => {
    if (process.ppid === parent) return;
    process.kill(process.pid, 'SIGTERM');
    setTimeout(() => { try { process.kill(-pgrp(), 'SIGKILL'); } catch {} process.exit(3); }, 5000).unref();
  }, 1000);
  watchdog.unref();
  try {
    const block = await probeRun(options);
    writeFileSync(join(options.runDir, 'block.json'), `${JSON.stringify(block, null, 2)}\n`, { mode: 0o600 });
    return 0;
  } catch (error) {
    const established = error instanceof ProbeFailure ? error.established : false;
    const identity = error instanceof IdentityMismatch ? { pinned: error.pinned, found: error.found } : {};
    writeFileSync(join(options.runDir, 'failure.json'), `${JSON.stringify({ cause: error instanceof Error ? error.message : String(error), established, ...identity }, null, 2)}\n`, { mode: 0o600 });
    return 1;
  } finally {
    clearInterval(watchdog);
  }
}

/** This process's group id, from /proc. */
function pgrp() {
  return Number(readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /s, '').split(' ')[2]);
}
