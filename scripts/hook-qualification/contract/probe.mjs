// @ts-check
// The probe a reserved attempt launches, inside a loopback-only network namespace: the routes selection
// programs judged against the installer's own bindings over the host's hook table, decode --live against
// the benchmark's timed inputs, and the live probes for the session mode. It writes block.json (the run's
// contract block) or failure.json ({cause, established}) into its run directory and nothing elsewhere.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { QUALIFICATION_ROLES } from '../../../src/install/qualification.js';
import { compareLive, decodedOf } from '../decode.mjs';
import { checkoutIdentity, interfaces, runProbe } from '../probes/cli.mjs';
import { buildTimedInput } from '../run.mjs';
import { judgeRoute, runSelection } from '../selection.mjs';
import { contractBlock, decodeFinding, selectionFinding } from './cells.mjs';
import { HARNESS_ERROR, readVersion } from './host.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** The live probes each mode runs, in order. */
export const LIVE = Object.freeze(['delivery', 'stop-retry', 'outer-timeout', 'outer-kill']);
/** The Codex routes program that would observe selection and payloads does not exist yet. */
const CODEX_SELECTION_OWNER = 'relay-b3dc99';
const PROBE_MODULES = { 'claude-code': '../probes/claude.mjs', codex: '../probes/codex.mjs' };
// Claude Code -p reports a tool it does not offer, such as AskUserQuestion, as unknown.
const UNKNOWN_ASK = /(?:Unknown tool|No such tool available):?\s*"?AskUserQuestion/i;

/** A refusal or failure the probe names: written to failure.json by the caller. */
export class ProbeFailure extends Error {
  /** @param {string} cause @param {boolean} established */
  constructor(cause, established) { super(cause); this.established = established; }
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
 * Selection and decode findings for Claude Code: run the routes program and the default program (whose
 * startup and resumed turns show SessionStart's two cases) on the installer's settings, judge every route on
 * the run that elicits it, and compare each route's live payloads with its timed input.
 * @param {{runDir: string, mode: string, version: string, binary: string, label: string, bindings: {event: string}[], settings: string|null, manifestSets: string[], workload: string, checkout: string}} options
 */
async function claudeSelection({ runDir, mode, version, binary, label, bindings, settings, manifestSets, workload, checkout }) {
  const { planHooks } = await import(pathToFileURL(join(checkout, 'src/install/hooks.js')).href);
  const installer = join(runDir, 'installer');
  mkdirSync(installer, { recursive: true, mode: 0o700 });
  // The installer's own bindings over the host's hook table, as `relay install` would write them here.
  const host = settings !== null && existsSync(settings) ? { hooks: JSON.parse(readFileSync(settings, 'utf8')).hooks ?? {} } : { hooks: {} };
  const settingsFile = join(installer, 'settings.json');
  writeFileSync(settingsFile, planHooks({ text: JSON.stringify(host, null, 2), harness: 'claude-code', relayBin: join(checkout, 'bin/relay.js'),
    subscribersPath: join(installer, 'subscribers.json'), nodeBin: process.execPath, bindings }), { mode: 0o600 });
  /** @type {Record<string, string|{error: string}>} */
  const runs = {};
  for (const program of ['routes', 'default']) {
    const output = join(runDir, `selection-${program}`);
    try { await runSelection({ settings: settingsFile, output, side: 'candidate', mode, program: program === 'default' ? null : program, claude: binary }); runs[program] = output; }
    catch (error) { runs[program] = { error: error instanceof Error ? error.message : String(error) }; }
  }
  const runFor = (/** @type {string} */ event) => runs[event === 'SessionStart' ? 'default' : 'routes'];
  const excused = (/** @type {string} */ event) => {
    const run = runFor(event);
    return event === 'PreToolUse' && mode === 'print' && typeof run === 'string' && askUnknown(run) ? ['AskUserQuestion'] : [];
  };
  /** @type {Map<string, any>} */
  const judged = new Map(), decoded = new Map();
  for (const { event } of bindings) {
    const run = runFor(event);
    if (typeof run !== 'string') { judged.set(event, run); continue; }
    try { judged.set(event, judgeRoute([run], { route: event, version, mode, notApplicable: excused(event) }).reports[0]); }
    catch (error) { judged.set(event, { error: error instanceof Error ? error.message : String(error) }); }
  }
  const { normalizeHookEvent } = await import(pathToFileURL(join(checkout, 'src/adapters/hook-event.js')).href);
  const payloadBytes = JSON.parse(readFileSync(workload, 'utf8')).qualification.payloadBytes;
  for (const argument of manifestSets) {
    const at = argument.indexOf('='), file = resolve(at < 0 ? argument : argument.slice(0, at));
    const set = JSON.parse(readFileSync(file, 'utf8'));
    for (const manifest of set.manifests ?? [set]) {
      if (manifest.harness !== 'claude-code' || decoded.has(manifest.event) || !bindings.some((binding) => binding.event === manifest.event)) continue;
      const run = runFor(manifest.event);
      if (typeof run !== 'string') { decoded.set(manifest.event, run); continue; }
      try {
        const fixture = at < 0 ? resolve(dirname(file), manifest.fixture) : resolve(argument.slice(at + 1));
        const built = buildTimedInput(manifest, { fixture, payloadBytes });
        const timed = decodedOf(normalizeHookEvent(manifest.harness, manifest.event, built.input, { invokingCwd: built.cwd }));
        decoded.set(manifest.event, compareLive({ runDir: run, manifest, timed, version, mode, normalizeHookEvent }));
      } catch (error) { decoded.set(manifest.event, { error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  return {
    selection: (/** @type {string} */ event) => selectionFinding(label, judged.get(event), event),
    decode: (/** @type {string} */ event) => decodeFinding(label, decoded.get(event), event, excused(event)),
  };
}

/**
 * The whole probe for one harness version and mode. Throws ProbeFailure for a run that cannot proceed;
 * otherwise returns the run's contract block.
 * @param {{harness: string, mode: string, version: string, runDir: string, binary: string, settings: string|null, manifestSets: string[],
 *   workload: string, checkout?: string, network?: () => string[], now?: () => Date}} options
 */
export async function probeRun({ harness, mode, version, runDir, binary, settings, manifestSets, workload, checkout = ROOT, network = interfaces, now = () => new Date() }) {
  const visible = network();
  if (visible.length !== 1 || visible[0] !== 'lo') throw new ProbeFailure(`interfaces ${visible.join(', ')} are visible; the probe runs only under bwrap --unshare-net`, true);
  const read = (/** @type {string} */ when) => {
    const found = readVersion(binary, process.env.PATH);
    if ('error' in found) throw new ProbeFailure(`${HARNESS_ERROR} ${when}: ${found.error}`, true);
    if (found.version !== version) throw new ProbeFailure(`${binary} is now ${found.version}, not the reserved ${version}`, false);
  };
  read('at start');
  const identity = checkoutIdentity(checkout, ['bin', 'src', 'package.json']);
  if (identity.dirty) throw new ProbeFailure(`the relay checkout ${checkout} has uncommitted runtime changes (bin, src or package.json)`, true);
  const label = `contract probe ${basename(runDir)} (relay ${identity.commit.slice(0, 12)}, ${harness} ${version} ${mode})`;
  const module = await import(PROBE_MODULES[/** @type {keyof typeof PROBE_MODULES} */ (harness)]);
  const { bindingsFor } = await import(pathToFileURL(join(checkout, 'src/install/hooks.js')).href);
  const bindings = bindingsFor(harness);
  const findings = harness === 'claude-code'
    ? await claudeSelection({ runDir, mode, version, binary, label, bindings, settings, manifestSets, workload, checkout })
    : {
      selection: () => ({ finding: { status: /** @type {const} */ ('unknown'), evidence: [`${label}: no ${harness} routes program exists to observe selection`], owner: CODEX_SELECTION_OWNER }, cases: [] }),
      decode: () => ({ status: /** @type {const} */ ('unknown'), evidence: [`${label}: no ${harness} routes program records live payloads to decode`], owner: CODEX_SELECTION_OWNER }),
    };
  /** @type {Record<string, any>} */
  const probes = {};
  for (const name of LIVE) {
    try { probes[name] = await runProbe({ harness, probe: name, output: join(runDir, `live-${name}`), mode, relay: checkout, harnessBin: binary, network }); }
    catch (error) { probes[name] = { error: error instanceof Error ? error.message : String(error) }; }
  }
  read('at the end');
  return contractBlock({ harness, version, mode, platform: process.platform, relayCommit: identity.commit, at: now().toISOString(),
    note: `${label}: routes and default selection programs, decode --live over ${manifestSets.length} manifest sets, live probes ${LIVE.join(', ')}`,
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
    writeFileSync(join(options.runDir, 'failure.json'), `${JSON.stringify({ cause: error instanceof Error ? error.message : String(error), established }, null, 2)}\n`, { mode: 0o600 });
    return 1;
  } finally {
    clearInterval(watchdog);
  }
}

/** This process's group id, from /proc. */
function pgrp() {
  return Number(readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /s, '').split(' ')[2]);
}
