// @ts-check
// The acceptance comparator: what an event already runs on a host, frozen in a manifest. An
// already-relayed event runs the deployed relay branch beside the native branches being migrated;
// a not-yet-relayed event runs its native branches only. Branches launch on the harness's verified
// schedule and the event is timed from the first launch until the last branch has exited and its
// process group is empty: a parallel event is its critical path, never a sum of branches.
import { spawn } from 'node:child_process';
import { commandWords } from './hook-settings.mjs';

const KINDS = ['deployed-relay-plus-native', 'native-only'];
/** @type {(message: string) => never} */
const fail = (message) => { throw Object.assign(new Error(message), { code: 'BASELINE_INVALID' }); };
/** @param {unknown} v */
const text = (v) => typeof v === 'string' && v.trim().length > 0;
/** @param {unknown} v */
const digest = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

const CASE_TOKEN = /^[A-Za-z0-9_]+$/;

/**
 * Whether the deployed settings inventory relays this event (and matcher case, when the inventory declares
 * per-case coverage in `relayedCases`). Refuses malformed `relayedCases` or a nonempty per-case entry whose
 * event is missing from `relayedEvents`.
 * @param {any} inventory @param {string} event @param {string|undefined} [matcherCase] @returns {boolean}
 */
export function eventRelayed(inventory, event, matcherCase = undefined) {
  if (!inventory || !Array.isArray(inventory.relayedEvents) || !inventory.relayedEvents.every(text)) fail('the manifest needs inventory.relayedEvents');
  const cases = inventory.relayedCases;
  if (cases !== undefined) {
    if (cases === null || typeof cases !== 'object' || Array.isArray(cases)) fail('inventory.relayedCases must be a map of event to literal matcher cases');
    for (const [key, list] of Object.entries(cases)) {
      if (!Array.isArray(list) || !list.every((item) => typeof item === 'string' && CASE_TOKEN.test(item)) || new Set(list).size !== list.length) {
        fail(`inventory.relayedCases.${key} must list distinct literal matcher cases`);
      }
      if (list.length > 0 && !inventory.relayedEvents.includes(key)) fail(`inventory.relayedCases.${key} names relayed cases for an event absent from inventory.relayedEvents`);
      if (list.length === 0 && inventory.relayedEvents.includes(key)) fail(`inventory.relayedCases.${key} cannot be empty for an event listed in inventory.relayedEvents`);
    }
    if (matcherCase !== undefined && Object.hasOwn(cases, event)) return cases[event].includes(matcherCase);
  }
  return inventory.relayedEvents.includes(event);
}

/**
 * Accepts a frozen manifest for exactly this harness and event, or refuses: there is no fallback to
 * another baseline.
 * @param {any} manifest @param {{harness: string, event: string}} target
 */
export function validateManifest(manifest, { harness, event }) {
  if (manifest === null || typeof manifest !== 'object' || manifest.schema !== 1) fail('baseline manifest must be schema 1');
  for (const key of ['host', 'harness', 'version', 'mode', 'event']) if (!text(manifest[key])) fail(`baseline manifest needs ${key}`);
  if (manifest.harness !== harness || manifest.event !== event) fail(`baseline manifest is for ${manifest.harness} ${manifest.event}, not ${harness} ${event}`);
  if (!KINDS.includes(manifest.baselineKind)) fail('baselineKind must be deployed-relay-plus-native or native-only');
  if (!manifest.settings || !text(manifest.settings.commit) || !text(manifest.settings.path) || !text(manifest.settings.blob)) fail('baseline manifest needs the settings identity it was read from');
  if (!manifest.schedule || !['parallel', 'serial'].includes(manifest.schedule.kind) || !text(manifest.schedule.evidence)) fail('the branch schedule needs its kind and evidence');
  if (!Array.isArray(manifest.branches) || manifest.branches.length === 0) fail('baseline manifest needs branches');
  const names = new Set();
  for (const branch of manifest.branches) {
    if (!branch || !text(branch.name) || !['deployed-relay', 'native'].includes(branch.role) || !Array.isArray(branch.argv) || !branch.argv.length || !branch.argv.every(text)) fail('each branch needs a name, role and argv');
    if (names.has(branch.name)) fail(`branch ${branch.name} appears twice`);
    names.add(branch.name);
  }
  const relays = manifest.branches.filter((b) => b.role === 'deployed-relay');
  if (manifest.baselineKind === 'deployed-relay-plus-native') {
    if (relays.length !== 1) fail('an already-relayed event needs exactly one deployed relay branch');
    const d = manifest.deployed;
    if (!d || !text(d.version) || !text(d.relayEntry) || !digest(d.packageSha256) || !digest(d.configSha256)) fail('the deployed relay needs its version, entry and package and config digests');
  } else if (relays.length !== 0 || manifest.deployed) fail('a native-only baseline has no deployed relay');
  if (!manifest.candidate || !digest(manifest.candidate.configSha256)) fail('baseline manifest needs the candidate config digest');
  const nothingMigrates = manifest.baselineKind === 'native-only' && manifest.branches.every((/** @type {any} */ b) => b.role === 'native' && b.migrates === false);
  const addsSubscribers = Object.hasOwn(manifest, 'candidateNotices') || Object.hasOwn(manifest, 'candidateObservers');
  if (!Array.isArray(manifest.replacementMap) || (manifest.replacementMap.length === 0 && !(nothingMigrates && addsSubscribers))
    || !manifest.replacementMap.every((/** @type {any} */ e) => e && text(e.invocation) && text(e.baseline) && text(e.candidate))) fail('baseline manifest needs a replacement map');
  if (manifest.case !== undefined && (typeof manifest.case !== 'string' || !CASE_TOKEN.test(manifest.case))) fail('case must name one literal matcher case of the event');
  if (manifest.inventory !== undefined) {
    if (manifest.inventory === null || typeof manifest.inventory !== 'object' || Array.isArray(manifest.inventory)) fail('manifest.inventory must be an object');
    if (Object.hasOwn(manifest.inventory, 'relayedCases')) eventRelayed(manifest.inventory, event, manifest.case);
  }
  candidateAddition(manifest);
  declaredNotices(manifest);
  declaredObservers(manifest);
  declaredCandidateBranches(manifest);
  return manifest;
}

/**
 * The candidate notices a manifest declares (`candidateNotices`), or none: new notice policy the
 * deployed route has no counterpart for. Each runs once in every candidate sample inside the
 * candidate relay, doing the standard fixture work, so its cost is charged to the candidate; no
 * replacement map entry may also credit it.
 * @param {any} manifest @returns {string[]}
 */
export function declaredNotices(manifest) {
  if (!Object.hasOwn(manifest, 'candidateNotices')) return [];
  const list = manifest.candidateNotices;
  if (!Array.isArray(list) || list.length === 0 || !list.every((v) => typeof v === 'string' && /^candidate:[^\s:]+$/.test(v)) || new Set(list).size !== list.length) {
    fail('candidateNotices must list distinct candidate:<name> invocations');
  }
  if (!Array.isArray(manifest.replacementMap)) fail('candidateNotices needs the replacement map that pairs every other invocation');
  const credited = manifest.replacementMap.find((/** @type {any} */ e) => list.includes(e?.candidate));
  if (credited) fail(`the replacement map also credits the candidate notice ${credited.candidate}`);
  if (list.includes(manifest.candidateOnly)) fail('candidateOnly and candidateNotices name the same invocation');
  return list;
}

/**
 * The subscribers the declared candidate notices name, checked against the configurations: each is a
 * notice in the candidate config, and no deployed configuration runs a subscriber of that name.
 * @param {any} manifest @param {{candidate: {subscribers: any[]}, deployed: {subscribers: any[]}[]}} configs
 * @returns {string[]}
 */
export function checkNotices(manifest, { candidate, deployed }) {
  return declaredNotices(manifest).map((invocation) => {
    const name = invocation.slice('candidate:'.length);
    const subscriber = candidate.subscribers.find((s) => s.name === name);
    if (!subscriber) fail(`the candidate config has no subscriber ${name}`);
    if (subscriber.role !== 'notice') fail(`candidate subscriber ${name} has role ${subscriber.role}; a candidate notice must have role notice`);
    if (deployed.some((config) => config.subscribers.some((s) => s.name === name))) fail(`the deployed side already runs ${name}; it is not new notice work`);
    return name;
  });
}

/**
 * The candidate observers a manifest declares (`candidateObservers`), or none: new observer subscribers
 * with no deployed counterpart (such as an event or source that never ran relay). Each runs once in
 * every candidate sample inside the candidate relay, doing the standard fixture work, so its cost is
 * charged to the candidate; no replacement map entry may also credit it.
 * @param {any} manifest @returns {string[]}
 */
export function declaredObservers(manifest) {
  if (!Object.hasOwn(manifest, 'candidateObservers')) return [];
  const list = manifest.candidateObservers;
  if (!Array.isArray(list) || list.length === 0 || !list.every((v) => typeof v === 'string' && /^candidate:[^\s:]+$/.test(v)) || new Set(list).size !== list.length) {
    fail('candidateObservers must list distinct candidate:<name> invocations');
  }
  if (!Array.isArray(manifest.replacementMap)) fail('candidateObservers needs the replacement map that pairs every other invocation');
  const credited = manifest.replacementMap.find((/** @type {any} */ e) => list.includes(e?.candidate));
  if (credited) fail(`the replacement map also credits the candidate observer ${credited.candidate}`);
  if (list.includes(manifest.candidateOnly)) fail('candidateOnly and candidateObservers name the same invocation');
  const notices = declaredNotices(manifest);
  if (list.some((item) => notices.includes(item))) fail('candidateNotices and candidateObservers name the same invocation');
  return list;
}

/**
 * The subscribers the declared candidate observers name, checked against the configurations: each is an
 * observer in the candidate config, and no deployed configuration runs a subscriber of that name.
 * @param {any} manifest @param {{candidate: {subscribers: any[]}, deployed: {subscribers: any[]}[]}} configs
 * @returns {string[]}
 */
export function checkObservers(manifest, { candidate, deployed }) {
  return declaredObservers(manifest).map((invocation) => {
    const name = invocation.slice('candidate:'.length);
    const subscriber = candidate.subscribers.find((s) => s.name === name);
    if (!subscriber) fail(`the candidate config has no subscriber ${name}`);
    if (subscriber.role !== 'observer') fail(`candidate subscriber ${name} has role ${subscriber.role}; a candidate observer must have role observer`);
    if (deployed.some((config) => config.subscribers.some((s) => s.name === name))) fail(`the deployed side already runs ${name}; it is not new observer work`);
    return name;
  });
}

/**
 * New native commands added on the candidate side only (`candidateBranches`), such as a native hook
 * widened onto a source that never ran it in the replaced deployment. Each runs once per candidate
 * sample and never on the baseline, with its cost charged to the candidate.
 * @param {any} manifest @returns {any[]}
 */
export function declaredCandidateBranches(manifest) {
  if (!Object.hasOwn(manifest, 'candidateBranches') || manifest.candidateBranches === undefined) return [];
  const list = manifest.candidateBranches;
  if (!Array.isArray(list) || list.length === 0) fail('candidateBranches must be a nonempty array of native branches');
  const baselineNames = new Set((manifest.branches ?? []).map((/** @type {any} */ b) => b?.name));
  const seen = new Set();
  for (const branch of list) {
    if (!branch || !text(branch.name) || branch.role !== 'native' || (branch.migrates !== undefined && branch.migrates !== false)
      || !text(branch.fixture) || !Array.isArray(branch.argv) || !branch.argv.length || !branch.argv.every(text)) {
      fail('candidateBranches entries must be native branches with name, fixture and argv (and not migrates: true)');
    }
    if (seen.has(branch.name) || baselineNames.has(branch.name)) fail(`candidateBranches name ${branch.name} duplicates an existing branch`);
    if ((manifest.replacementMap ?? []).some((/** @type {any} */ e) => e?.baseline === branch.name || e?.candidate === branch.name)) {
      fail(`candidateBranches entry ${branch.name} must not appear in replacementMap`);
    }
    seen.add(branch.name);
  }
  return list;
}

/**
 * The invocations `candidateOnly` may declare: addressed guards, which the deployed route has no policy
 * for. Each names the routes that may add it and the exact guard it is (docs/adapters.md, "Addressed
 * notice routes"). `command` guards run as a process, which the fixture stands in for; dispatch runs an
 * in-dispatch guard itself and starts no process, so its samples prove the notice it presented instead.
 * Either way the cost is charged to the candidate, as that of new notices is (`candidateNotices`).
 * @type {Readonly<Record<string, {route: string, harnesses: string[], event: string, kind: string, argvs: string[][], inDispatch: boolean}>>}
 */
const ADDITIONS = Object.freeze({
  'candidate:addressed-delivery': { route: 'Claude Code Stop', harnesses: ['claude-code'], event: 'Stop', kind: 'turn-end',
    argvs: [['relay', 'addressed', 'stop'], ['relay', 'addressed', 'stop', '--include-notices']], inDispatch: false },
  'candidate:addressed-context': { route: 'Claude Code or Codex PreToolUse', harnesses: ['claude-code', 'codex'], event: 'PreToolUse', kind: 'before-tool',
    argvs: [['relay', 'addressed', 'context']], inDispatch: true },
});

/**
 * The candidate-only invocation a manifest declares (`candidateOnly`), or null when it declares
 * none. Only an already-relayed route of the addition may declare it, and no replacement map entry may
 * also credit it.
 * @param {any} manifest @returns {string|null}
 */
export function candidateAddition(manifest) {
  if (!Object.hasOwn(manifest, 'candidateOnly')) return null;
  const invocation = manifest.candidateOnly;
  if (typeof invocation !== 'string' || !Object.hasOwn(ADDITIONS, invocation)) fail(`candidateOnly may name only ${Object.keys(ADDITIONS).join(' or ')}`);
  const { route, harnesses, event } = ADDITIONS[invocation];
  if (!harnesses.includes(manifest.harness) || manifest.event !== event) fail(`candidateOnly ${invocation} applies only to the ${route} route`);
  if (manifest.baselineKind !== 'deployed-relay-plus-native') fail('candidateOnly applies only to an already-relayed baseline');
  if (!Array.isArray(manifest.replacementMap)) fail('candidateOnly needs the replacement map that pairs every other invocation');
  if (manifest.replacementMap.some((/** @type {any} */ e) => e?.candidate === invocation)) fail('the replacement map also credits the candidate-only invocation');
  return invocation;
}

/**
 * Refuses a deployed baseline whose timed command is not the bound relay on the bound config: its branch must run
 * exactly `@NODE@ @DEPLOYED@ hook ... --subscribers @CONFIG@/<deployed.config> EVENT`, as positional arguments of a
 * bare `"$@"` or as one quoted command line. Otherwise another file's cost would be timed under this one's work.
 * @param {any} manifest
 */
export function checkDeployedBranch({ harness, event, baselineKind, deployed, branches }) {
  if (baselineKind !== 'deployed-relay-plus-native') return;
  const expected = ['@NODE@', '@DEPLOYED@', 'hook', '--harness', harness, '--outer-ms', String(deployed.outerMs), '--subscribers', `@CONFIG@/${deployed.config}`, event];
  const [shell, flag, script, ...rest] = branches.find((/** @type {any} */ b) => b.role === 'deployed-relay').argv;
  let words = null;
  if (shell === '/bin/sh' && flag === '-c' && script === '"$@"') words = rest.slice(1);
  else if (shell === '/bin/sh' && flag === '-c' && rest.length === 0) try { words = commandWords(script); } catch { /* more than one plain command: refused below */ }
  if (!same(words, expected)) fail(`${harness} ${event}: the deployed branch must run ${expected.join(' ')}`);
}

/** Whether dispatch presents the manifest's declared addition itself, with no subscriber process. @param {any} manifest */
export function presentsInDispatch(manifest) {
  const addition = candidateAddition(manifest);
  return addition !== null && ADDITIONS[addition].inDispatch;
}

/** @param {any} s */
const stopGuard = (s) => s.role === 'guard' && s.kinds.includes('turn-end') && (s.harnesses == null || s.harnesses.includes('claude-code'))
  && (s.nativeEvents == null || s.nativeEvents.includes('Stop'));
/** @param {any} s */
const runsAddressed = (s) => s.purpose === 'addressed-delivery' || (Array.isArray(s.argv) && s.argv[0] === 'relay' && s.argv[1] === 'addressed');
/** @param {unknown} a @param {unknown} b */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The subscriber a declared addition names, checked against the configurations themselves: the
 * candidate's schema-3 addressed guard, exactly as ADDITIONS gives it, and at Stop the last guard that
 * matches; no deployed configuration runs an addressed guard. Returns its name, or null without a
 * declaration.
 * @param {any} manifest @param {{candidate: {schema: number, subscribers: any[]}, deployed: {subscribers: any[]}[]}} configs
 * @returns {string|null}
 */
export function checkAddition(manifest, { candidate, deployed }) {
  const addition = candidateAddition(manifest);
  if (addition === null) return null;
  const { event, kind, argvs, inDispatch } = ADDITIONS[addition], name = addition.slice('candidate:'.length);
  if (candidate.schema !== 3) fail(`the candidate-only ${name} needs a schema 3 candidate config`);
  const index = candidate.subscribers.findIndex((s) => s.name === name);
  if (index === -1) fail(`the candidate config has no subscriber ${name}`);
  const guard = candidate.subscribers[index];
  if (guard.purpose !== 'addressed-delivery' || guard.role !== 'guard' || !argvs.some((argv) => same(guard.argv, argv)) || !same(guard.kinds, [kind])
    || !same(guard.harnesses, [manifest.harness]) || !same(guard.nativeEvents, [event]) || (inDispatch && !same(guard.privateFields, []))) {
    fail(`candidate subscriber ${name} is not the exact addressed ${event} guard (${argvs.map((argv) => argv.join(' ')).join(' or ')}${inDispatch ? ' with privateFields []' : ''})`);
  }
  const later = event === 'Stop' ? candidate.subscribers.slice(index + 1).find(stopGuard) : undefined;
  if (later) fail(`the candidate runs guard ${later.name} after ${name}; the addressed guard is the last Claude Code Stop guard`);
  if (candidate.subscribers.filter(runsAddressed).length !== 1) fail(`the candidate runs more than one addressed binding`);
  for (const config of deployed) {
    const found = config.subscribers.find(runsAddressed);
    if (found) fail(`the deployed side already runs the addressed guard as ${found.name}; ${name} is not candidate-only work`);
  }
  return name;
}

/**
 * The replacement map accounts for every invocation exactly once on each side: existing work is
 * neither dropped from the candidate nor credited only to one side. A declared candidate-only
 * invocation, and each declared candidate notice, runs exactly once on the candidate side and pairs
 * with nothing.
 * @param {any} manifest @param {{baseline: string[], candidate: string[]}} sides
 */
export function checkRetainedWork(manifest, { baseline, candidate }) {
  const addition = candidateAddition(manifest);
  if (addition !== null) {
    if (!candidate.includes(addition)) fail(`the candidate does not run its declared candidate-only ${addition}`);
    candidate = [...candidate]; candidate.splice(candidate.indexOf(addition), 1);
  }
  for (const notice of declaredNotices(manifest)) {
    if (!candidate.includes(notice)) fail(`the candidate does not run its declared candidate notice ${notice}`);
    candidate = [...candidate]; candidate.splice(candidate.indexOf(notice), 1);
  }
  for (const observer of declaredObservers(manifest)) {
    if (!candidate.includes(observer)) fail(`the candidate does not run its declared candidate observer ${observer}`);
    candidate = [...candidate]; candidate.splice(candidate.indexOf(observer), 1);
  }
  for (const [side, listed] of /** @type {[string, string[]][]} */ ([['baseline', baseline], ['candidate', candidate]])) {
    const mapped = manifest.replacementMap.map((/** @type {any} */ e) => e[side]);
    if (new Set(mapped).size !== mapped.length) fail(`the replacement map names a ${side} invocation twice`);
    const missing = mapped.filter((/** @type {string} */ ref) => !listed.includes(ref)), extra = listed.filter((ref) => !mapped.includes(ref));
    if (missing.length || extra.length || new Set(listed).size !== listed.length) fail(`${side} work does not match the replacement map (missing ${missing.join(',') || 'none'}; unmapped ${extra.join(',') || 'none'})`);
  }
}

/**
 * The invocation lists each side actually runs: deployed relay subscribers and native branches for
 * the baseline, candidate relay subscribers for the candidate, from the configurations themselves.
 * @param {{deployed: {subscribers: {name: string}[]}|null, candidate: {subscribers: {name: string}[]}, native: string[]}} sides
 */
export function workLists({ deployed, candidate, native }) {
  return { baseline: [...(deployed?.subscribers ?? []).map((s) => `deployed-relay:${s.name}`), ...native],
    candidate: candidate.subscribers.map((s) => `candidate:${s.name}`) };
}

/** @param {number} pgid */
const groupExists = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (error) { return /** @type {any} */ (error).code === 'EPERM'; } };

/** @param {Promise<unknown>} promise @param {number} ms */
const within = (promise, ms) => {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  return Promise.race([promise, new Promise((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
};

const CAPTURE_LIMIT = 65536;
/**
 * Runs one event sample of the frozen composition. Each branch reports when it started relative to
 * the event and, with `capture`, its stdout and stderr (each capped at 64 KiB; both sides of a
 * comparison capture alike), read until its pipes close, at most `drainMs` after its group drained,
 * and not counted in its time. A branch named in `branchEnv` runs in that environment, every other
 * one in `env`.
 * @param {any} manifest @param {{event: string, input: string, env: NodeJS.ProcessEnv, branchEnv?: Record<string, NodeJS.ProcessEnv>, cwd: string, drainMs?: number, capture?: boolean}} options
 * @returns {Promise<{elapsedMs: number, branches: {name: string, startedMs: number, elapsedMs: number, status: string, pid: number|null, stdout?: string, stderr?: string}[], statuses: string[], survivors: string[]}>}
 */
export async function runBaseline(manifest, { event, input, env, branchEnv = {}, cwd, drainMs = 1000, capture = false }) {
  validateManifest(manifest, { harness: manifest.harness, event });
  const started = performance.now();
  /** @param {any} branch */
  const launch = (branch) => new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(branch.argv[0], branch.argv.slice(1), { stdio: ['pipe', capture ? 'pipe' : 'ignore', capture ? 'pipe' : 'ignore'], env: branchEnv[branch.name] ?? env, cwd, detached: true });
    const out = { stdout: '', stderr: '' };
    if (capture) for (const name of /** @type {const} */ (['stdout', 'stderr'])) child[name]?.on('data', (chunk) => { if (out[name].length < CAPTURE_LIMIT) out[name] = (out[name] + chunk).slice(0, CAPTURE_LIMIT); });
    // 'close' follows both the exit and the end of the captured pipes.
    const closed = new Promise((r) => child.once('close', r));
    child.stdin.on('error', () => {}); child.stdin.end(input);
    const base = { name: branch.name, startedMs: t0 - started };
    child.once('error', () => { const now = performance.now(); resolve({ ...base, elapsedMs: now - t0, endedAt: now, status: 'spawn-failed', pgid: null, ...(capture ? out : {}) }); });
    child.once('exit', async (code, signal) => {
      // The branch counts as done when its whole group has drained; survivors are reported, not hidden.
      const until = performance.now() + drainMs;
      while (child.pid !== undefined && groupExists(child.pid) && performance.now() < until) await new Promise((r) => setTimeout(r, 2));
      const endedAt = performance.now();
      // Output can still be in the pipes at the drain. Reading it is not branch time, and it is
      // bounded: a process outside the group can hold the pipes open.
      if (capture) await within(closed, drainMs);
      resolve({ ...base, elapsedMs: endedAt - t0, endedAt, status: signal ? `signal ${signal}` : `exited ${code}`, pgid: child.pid ?? null, ...(capture ? out : {}) });
    });
  });
  /** @type {any[]} */
  const results = [];
  if (manifest.schedule.kind === 'parallel') results.push(...await Promise.all(manifest.branches.map(launch)));
  else for (const branch of manifest.branches) results.push(await launch(branch));
  const elapsedMs = Math.max(...results.map((r) => r.endedAt)) - started;
  // Survivors are recorded before the rescue kill, which is itself a baseline failure.
  const survivors = results.filter((r) => r.pgid !== null && groupExists(r.pgid)).map((r) => r.name);
  for (const r of results) if (r.pgid !== null && groupExists(r.pgid)) { try { process.kill(-r.pgid, 'SIGKILL'); } catch {} }
  return { elapsedMs, branches: results.map(({ pgid, endedAt, ...rest }) => ({ ...rest, pid: pgid })), statuses: results.map((r) => r.status), survivors };
}
