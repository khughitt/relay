// @ts-check
import { adapterFor, hookEventOf } from './adapters/index.js';
import { normalizeHookEvent, registryEventFor, projectEnvelope } from './adapters/hook-event.js';
import { appDataDirFromPayload } from './adapters/agy.js';
import { readNativeInput } from './adapters/payload.js';
import { parseReply, CONTEXT_LIMIT } from './adapters/reply.js';
import { paths as defaultPaths } from './bus/paths.js';
import { applyEvent, reapRegistry, readAuthoritative } from './bus/transaction.js';
import { relayError } from './protocol.js';
import { describe, refusalReason, retryEscapes, readRecoveryInput, failureReply, parseNoticeReply, combineContext } from './dispatch-failure.js';
import { loadSubscribers, subscriberFile, matchSubscribers, hasConfiguredGuard, checkBudget, budgetFor, RECONCILE } from './subscribers.js';
import { CLEANUP_MS, SUPERVISOR_STARTUP_MS as STARTUP_MS } from './child.js';
import { resolveExecutable } from './executable.js';
import { createProcessOps } from './bus/proc.js';
import { monotonicMs } from './identity/addressed.js';
import { prepareClaudeProvenance, PROVENANCE_MS } from './provenance.js';
import { admitPresenter, LOOKUP_MS, lookupPending, presenterRoute } from './delivery/index.js';
import { join } from 'node:path';
import * as fs from 'node:fs/promises';

const NONE = Object.freeze({ refuse: false, context: false });
/** @param {string[]} list */
const lines = (list) => list.map((line) => `${line}\n`).join('');
const DIAGNOSTICS_LIMIT = 64 * 1024;
// Diagnostics are metadata, capped in aggregate: lines past the cap are replaced by one marker.
/** @param {string[]} list */
function diagnosticsFor(list) {
  const kept = []; let bytes = 0;
  for (const line of list) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > DIAGNOSTICS_LIMIT) { kept.push(`DIAGNOSTICS_TRUNCATED: ${list.length - kept.length} more line(s) omitted`); break; }
    kept.push(line);
  }
  return kept;
}

// Filesystem operations (lock, read/write agents.json, rename) do not consult the deadline. This races a unit of work against
// the remaining budget; the work itself is left to finish or fail on its own.
/** @template T @param {() => Promise<T>} thunk @param {{clock: () => number, deadline: number}} timing @param {string} message @returns {Promise<T>} */
export function bounded(thunk, { clock, deadline }, message) {
  const remaining = deadline - clock();
  if (remaining <= 0) return Promise.reject(relayError('DEADLINE_EXCEEDED', message));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(relayError('DEADLINE_EXCEEDED', message)), remaining);
    thunk().then((value) => { clearTimeout(timer); clock() >= deadline ? reject(relayError('DEADLINE_EXCEEDED', message)) : resolve(value); },
      (error) => { clearTimeout(timer); reject(error); });
  });
}

// The registry position an observer is told about: the published generation/revision, or why there is none.
/** @param {import("./types.js").RegistryResult} result @returns {import("./types.js").RegistryAccess} */
export const accessFor = (result) => result.snapshot === null ? { status: 'unavailable', code: 'NO_SNAPSHOT' }
  : { status: 'ready', generation: result.snapshot.generation, revision: result.snapshot.revision };
// Reconciliation carries no event: the registry position and the rows pruned for dead processes.
/** @param {import("./types.js").Subscriber} subscriber @param {import("./types.js").RegistryResult} result @returns {import("./types.js").ReconcileEnvelope} */
export const reconcileEnvelope = (subscriber, result) => ({ schema: 2, type: 'reconcile', subscriber: subscriber.name, registry: accessFor(result), reaped: result.reaped });
const EXPIRED = Symbol('expired');
const NOT_REQUESTED = Object.freeze({ status: /** @type {'not-requested'} */ ('not-requested') });

/**
 * @typedef {{candidate: string, realPath: string}} Selected
 * @typedef {(subscriber: import("./types.js").Subscriber, input: string) => Promise<{result: import("./types.js").ChildResult, selected: Selected}>} Launch
 * @typedef {Awaited<ReturnType<typeof import('./child-supervisor.js').createChildSupervisor>>} Supervisor
 * @typedef {(options: {deadline: number, sessionHandle: import("./types.js").Handle|null, recordDir: string|null, clock: () => number}) => Promise<Pick<Supervisor, 'runChild'|'close'|'recording'>>} Supervise
 */
// Which installed copy ran (or was refused): metadata only, never argv or input.
/** @param {Partial<Selected>|null|undefined} selected */
const where = (selected) => selected?.candidate === undefined ? '' : ` (candidate ${selected.candidate}, real ${selected.realPath ?? 'unresolved'})`;

// Resolves a subscriber's command through the configured search path, then runs it through the
// dispatch's one supervisor with its literal arguments in the event cwd and that list as its PATH.
// The supervisor starts before the first subscriber, once per dispatch; a dispatch with no admitted
// subscriber starts none. close() is awaited by every path that started a supervisor.
/** @param {{cwd: string, searchPath: string[], env: NodeJS.ProcessEnv, clock: () => number, workDeadline: number, supervise: Supervise,
 *   sessionHandle: () => import("./types.js").Handle|null, recordDir: () => string|null, diagnostics: string[]}} options */
function launcher({ cwd, searchPath, env, clock, workDeadline, supervise, sessionHandle, recordDir, diagnostics }) {
  /** @type {Promise<Pick<Supervisor, 'runChild'|'close'|'recording'>>|null} */
  let supervisor = null;
  /** @type {Launch} */
  const launch = async (subscriber, input) => {
    // Start the supervisor while the command is found; a failed start is reported when it is awaited.
    if (supervisor === null) {
      supervisor = Promise.resolve().then(async () => {
        const started = await supervise({ deadline: workDeadline, sessionHandle: sessionHandle(), recordDir: recordDir(), clock });
        if (!started.recording) diagnostics.push('RECORD_UNAVAILABLE: the supervisor ownership record could not be written; live containment holds but a killed supervisor leaves no recovery evidence');
        return started;
      });
      supervisor.catch(() => {});
    }
    const resolved = await resolveExecutable(subscriber.argv[0], { searchPath, deadline: workDeadline, clock });
    const result = await (await supervisor).runChild([resolved.candidate, ...subscriber.argv.slice(1)], input,
      { deadline: workDeadline, timeoutMs: subscriber.timeoutMs, env: { ...env, PATH: searchPath.join(':') }, cwd });
    return { result, selected: resolved };
  };
  return {
    launch,
    started: () => supervisor !== null,
    /** @returns {Promise<{cleanup: 'complete'|'failed'}|null>} */
    async close() {
      const active = supervisor;
      supervisor = null;
      if (active === null) return null;
      try { return await (await active).close(); } catch { return { cleanup: 'failed' }; }
    },
  };
}
// A test's injected runner stands in for the supervisor's; it starts no process of its own.
/** @param {(argv: string[], input: string, options: any) => Promise<import("./types.js").ChildResult>} run @returns {Supervise} */
const injected = (run) => async () => ({ runChild: (argv, input, options) => run(argv, input, options), close: async () => ({ cleanup: 'complete' }), recording: true });
/** @param {import("./types.js").ChildResult} result */
const containmentFailure = (result) => result.cleanup === 'failed' || result.status === 'supervisor-failed';

/** @param {import("./types.js").Subscriber[]} observers @param {(observer: import("./types.js").Subscriber) => unknown} inputFor @param {{clock: () => number, workDeadline: number, launch: Launch, started: () => boolean, nativeEvent: string}} deps @param {string[]} diagnostics */
export async function runObservers(observers, inputFor, { clock, workDeadline, launch, started, nativeEvent }, diagnostics) {
  for (const observer of observers) {
    // An observer runs only with its whole timeout and cleanup reserve left, plus supervisor
    // startup when it would be the first subscriber; otherwise it is dropped, never deferred.
    if (clock() + observer.timeoutMs + CLEANUP_MS + (started() ? 0 : STARTUP_MS) > workDeadline) { diagnostics.push(`SUBSCRIBER_SKIPPED: ${observer.name} does not fit the remaining budget`); continue; }
    let launched;
    try { launched = await launch(observer, JSON.stringify(inputFor(observer))); }
    catch (caught) { const cause = /** @type {import('./types.js').Failure & Partial<Selected>} */ (caught); diagnostics.push(`SUBSCRIBER_FAILED: ${observer.name} ${nativeEvent} ${cause.code ?? 'IO_ERROR'}${where(cause)}`); continue; }
    const { result, selected } = launched;
    if (containmentFailure(result)) diagnostics.push(`CONTAINMENT_FAILED: ${observer.name} ${nativeEvent} ${result.status}${where(selected)}`);
    else if (result.status !== 'exited' || result.exitCode !== 0) diagnostics.push(`SUBSCRIBER_FAILED: ${observer.name} ${result.status}${result.exitCode === null ? '' : ` exit ${result.exitCode}`}${where(selected)}`);
    // An observer that selected private fields may echo them: its raw stderr is never forwarded.
    if (!observer.privateFields?.length) for (const line of result.stderr.split('\n').filter(Boolean)) diagnostics.push(`${observer.name}: ${line}`);
  }
}

// Leave the subscriber time to close its socket and write a normal guard reply.
const ADDRESSED_REPLY_RESERVE_MS = 100;
/**
 * Private keys this guard requires that failed their structural or size bound on this event.
 * Stop and SubagentStop guards evaluate their own exemptions first, so relay delivers invalid Facts
 * explicitly there instead of short-circuiting them.
 * @param {import("./types.js").Subscriber} guard @param {import("./types.js").HookEvent} event @returns {string[]}
 */
function invalidRequiredFields(guard, event) {
  if (event.kind === 'before-tool' && guard.privateFields === undefined) {
    return event.private.toolInput?.status !== 'valid' ? ['toolInput'] : [];
  }
  if ((event.kind === 'before-tool' || event.kind === 'prompt') && guard.privateFields !== undefined) {
    const fields = guard.privateFields.find((entry) => entry.nativeEvent === event.nativeEvent)?.fields ?? [];
    return fields.filter((key) => Object.hasOwn(event.private, key) && event.private[key]?.status === 'invalid');
  }
  return [];
}
/** @param {import("./types.js").Subscriber[]} guards @param {import("./types.js").HookEvent} event @param {import("./types.js").Capability} capability
 * @param {{clock: () => number, workDeadline: number, optionalDeadline: number, launch: Launch, started: () => boolean, sessionHandle: () => import('./types.js').Handle|null,
 *  lookup: (deadline: number) => Promise<import('./delivery/presenter.js').LookupOutcome>}} deps @param {string[]} diagnostics */
async function runGuards(guards, event, capability, { clock, workDeadline, optionalDeadline, launch, started, sessionHandle, lookup }, diagnostics) {
  const contexts = []; let denial = null, error = null, optionalDenial = null;
  /** @type {{name: string, context: string}[]} Presenter context, kept apart as the lowest-priority list. */
  const optionalContexts = [];
  /** @type {import('./types.js').Failure[]} Every mandatory guard failure, even when a denial wins. */
  const failures = [];
  // Presenters run after every mandatory guard, and none launches once one has denied or failed (R5): the
  // native reply then carries the mandatory outcome, so a presenter would spend a one-use slot for nothing.
  const ordered = [...guards.filter((g) => g.purpose !== 'addressed-delivery'), ...guards.filter((g) => g.purpose === 'addressed-delivery')];
  for (const guard of ordered) {
    const optional = guard.purpose === 'addressed-delivery';
    if (optional && (denial !== null || error !== null)) break;
    /** @param {import('./types.js').Failure} failure */
    const recordFailure = (failure) => {
      if (optional) diagnostics.push(`ADDRESSED_DELIVERY_FAILED: ${guard.name} ${event.nativeEvent} ${failure.code ?? 'GUARD_FAILED'}`);
      else { failures.push(failure); error ??= failure; }
    };
    let deliveryDeadline;
    if (optional) {
      const route = presenterRoute(event);
      if (route === null) continue;
      const startup = started() ? 0 : STARTUP_MS;
      const unfit = () => clock() + guard.timeoutMs + CLEANUP_MS + startup > optionalDeadline || guard.timeoutMs <= ADDRESSED_REPLY_RESERVE_MS;
      if (unfit()) {
        diagnostics.push(`ADDRESSED_DELIVERY_FAILED: ${guard.name} ${event.nativeEvent} DEADLINE_EXCEEDED`);
        continue;
      }
      // A mid-turn presenter spawns only after a positive in-process lookup, which may spend only the slack the
      // presenter's own run, startup and cleanup leave before the optional deadline, and never more than LOOKUP_MS.
      const slack = Math.min(optionalDeadline - clock() - guard.timeoutMs - CLEANUP_MS - startup, LOOKUP_MS);
      if (!await admitPresenter({ route, nativeEvent: event.nativeEvent, diagnostics, lookup: () => lookup(monotonicMs() + slack) })) continue;
      if (unfit()) {
        diagnostics.push(`ADDRESSED_DELIVERY_FAILED: ${guard.name} ${event.nativeEvent} DEADLINE_EXCEEDED`);
        continue;
      }
      deliveryDeadline = monotonicMs() + guard.timeoutMs - ADDRESSED_REPLY_RESERVE_MS;
    } else if (clock() >= workDeadline) {
      error ??= relayError('DEADLINE_EXCEEDED', `guard ${guard.name} did not start before the deadline`);
      break;
    }
    const invalidFields = invalidRequiredFields(guard, event);
    if (invalidFields.length > 0) {
      recordFailure(relayError('INVALID_INPUT', `guard ${guard.name} requires invalid private field(s): ${invalidFields.join(', ')}`));
      continue;
    }
    let input, result, selected;
    try {
      const envelope = projectEnvelope(event, guard, NOT_REQUESTED);
      if (deliveryDeadline === undefined) input = JSON.stringify(envelope);
      else input = JSON.stringify({ ...envelope, sessionHandle: sessionHandle(), deliveryDeadline });
    } catch (cause) { recordFailure(relayError('GUARD_FAILED', `guard ${guard.name} input serialization failed`, cause)); continue; }
    try { ({ result, selected } = await launch(guard, input)); }
    catch (caught) {
      const cause = /** @type {import('./types.js').Failure & Partial<Selected>} */ (caught);
      recordFailure(cause.code ? relayError(cause.code, `guard ${guard.name} ${event.nativeEvent}: ${cause.message}${where(cause)}`, cause)
        : relayError('GUARD_FAILED', `guard ${guard.name} invocation failed`, cause));
      continue;
    }
    try {
      if (containmentFailure(result)) throw relayError('CONTAINMENT_FAILED', `guard ${guard.name} ${result.status}: its process group was not contained${where(selected)}`);
      if (result.status !== 'exited') throw relayError('GUARD_FAILED', `guard ${guard.name} ${result.status}${where(selected)}`);
      if (result.exitCode !== 0) throw relayError('GUARD_FAILED', `guard ${guard.name} exited ${result.exitCode}${where(selected)}`);
      let reply;
      try { reply = parseReply(result.stdout); } catch (caught) { const cause = /** @type {import('./types.js').Failure} */ (caught); throw relayError(cause.code, `guard ${guard.name}: ${cause.message}`, cause); }
      if (reply.decision === 'deny') {
        // Only the Stop presenter's denial is its continuation; a mid-turn presenter never denies a tool call.
        if (optional && event.kind !== 'turn-end') throw relayError('INVALID_REPLY', `guard ${guard.name} denied outside Stop`);
        if (optional) optionalDenial ??= /** @type {string} */ (reply.reason);
        else denial ??= /** @type {string} */ (reply.reason);
      } else if (reply.context !== undefined) {
        if (!capability.context) throw relayError('UNSUPPORTED_REPLY', `guard ${guard.name} returned context on an event without a context channel`);
        if (optional) optionalContexts.push({ name: guard.name, context: reply.context });
        else contexts.push(reply.context);
      }
      if (optional) {
        // The optional command's diagnostic is a fixed token, never raw guard stderr.
        const code = /^ADDRESSED_LOOKUP_FAILED: (UNAVAILABLE|DEADLINE|INVALID_REPLY|UNCONFIRMED)\n$/.exec(result.stderr)?.[1];
        if (code) diagnostics.push(`ADDRESSED_DELIVERY_FAILED: ${guard.name} ${event.nativeEvent} ${code}`);
      }
    } catch (caught) { recordFailure(/** @type {import('./types.js').Failure} */ (caught)); }
  }
  return { denial, optionalDenial, error, contexts, optionalContexts, failures };
}

// Notices run after every guard allowed, before publication: a notice reading the registry sees
// this event's pre-publication state. A failed notice contributes nothing and fails open with a
// metadata diagnostic; its raw stderr and stdout are never forwarded.
/** @param {import("./types.js").Subscriber[]} notices @param {import("./types.js").HookEvent} event @param {{clock: () => number, workDeadline: number, launch: Launch, since: number}} deps @param {string[]} diagnostics */
async function runNotices(notices, event, { clock, workDeadline, launch, since }, diagnostics) {
  /** @type {{name: string, context: string}[]} */
  const contexts = [];
  for (const notice of notices) {
    /** @param {string} code @param {string} [detail] */
    const failed = (code, detail = '') => diagnostics.push(`NOTICE_FAILED: ${notice.name} ${event.nativeEvent} ${code} after ${Math.round(clock() - since)} ms${detail}`);
    if (clock() >= workDeadline) { failed('DEADLINE_EXCEEDED'); continue; }
    let launched;
    try { launched = await launch(notice, JSON.stringify(projectEnvelope(event, notice, NOT_REQUESTED))); }
    catch (caught) { const cause = /** @type {import('./types.js').Failure & Partial<Selected>} */ (caught); failed(String(cause.code ?? 'IO_ERROR'), where(cause)); continue; }
    const { result, selected } = launched;
    if (containmentFailure(result)) { failed('CONTAINMENT_FAILED', where(selected)); continue; }
    if (result.status !== 'exited' || result.exitCode !== 0) { failed(result.status === 'exited' ? `EXIT_${result.exitCode}` : result.status.toUpperCase(), where(selected)); continue; }
    try { const reply = parseNoticeReply(result.stdout); if (reply.context !== undefined) contexts.push({ name: notice.name, context: reply.context }); }
    catch (caught) { failed(String(/** @type {import('./types.js').Failure} */ (caught).code ?? 'INVALID_REPLY'), where(selected)); }
  }
  return contexts;
}

/** @typedef {(argv: string[], input: string, options: any) => Promise<import("./types.js").ChildResult>} Runner */
/** @typedef {{clock?: () => number, loadConfig?: typeof loadSubscribers, run?: Runner, supervise?: Supervise, apply?: typeof applyEvent, readInput?: typeof readNativeInput, applyOptions?: import("./types.js").RegistryOptions, paths?: import("./types.js").Paths, env?: NodeJS.ProcessEnv, invokingCwd?: string, provenance?: typeof prepareClaudeProvenance, launched?: import('node:child_process').ChildProcess|null, lookupPending?: typeof lookupPending}} DispatchDeps */
/** @typedef {{harness: string, nativeEvent: string, input: import("node:stream").Readable, outerMs?: number, subscribersPath: string}} DispatchRequest */
// A supervisor started early by `relay hook` (deps.launched) is adopted by the first subscriber, or
// released unused before the reply.
/** @param {DispatchRequest} request @param {DispatchDeps} [deps] */
export async function dispatchHook(request, deps = {}) {
  const launched = deps.launched ?? null;
  let adopted = false;
  /** @type {Supervise|undefined} */
  const adopt = launched !== null && deps.supervise === undefined && deps.run === undefined
    ? async (options) => {
      if (adopted) return supervisorFactory(options);
      adopted = true;
      return (await import('./child-supervisor.js')).createChildSupervisor({ ...options, launched });
    } : deps.supervise;
  try { return await dispatchOnce(request, { ...deps, ...(adopt === undefined ? {} : { supervise: adopt }) }); }
  finally { if (launched !== null && !adopted) await (await import('./supervisor-launch.js')).releaseSupervisor(launched); }
}

/** @param {DispatchRequest} request @param {DispatchDeps} [deps] */
async function dispatchOnce(request, deps = {}) {
  if (!request || typeof request.harness !== 'string' || typeof request.nativeEvent !== 'string') {
    return { stdout: '', stderr: 'INVALID_CONFIG: hook requires harness and nativeEvent\n', exitCode: 1 };
  }
  const { harness, nativeEvent, input, outerMs } = request;
  const clock = deps.clock ?? performance.now.bind(performance), start = clock();
  const { loadConfig = loadSubscribers, apply = applyEvent, readInput = readNativeInput, applyOptions = {} } = deps;
  const supervise = deps.supervise ?? (deps.run ? injected(deps.run) : supervisorFactory);
  /** @type {import("./types.js").Adapter} */
  let adapter;
  /** @type {import("./types.js").HookEventEntry} */
  let hookEvent;
  try { adapter = adapterFor(harness); hookEvent = hookEventOf(adapter, nativeEvent); }
  catch (caught) { return { stdout: '', stderr: `${describe(/** @type {import('./types.js').Failure} */ (caught))}\n`, exitCode: 1 }; }
  const diagnostics = /** @type {string[]} */ ([]);
  // A retry-escaping Stop reads its input first, with a fixed bound, so configuration, budget or
  // input failures can still see a validated retry flag and must not block that retry again.
  const recovery = retryEscapes(harness, nativeEvent) ? await readRecoveryInput(input, { harness, nativeEvent, clock }) : null;
  let guardlessVerified = false;
  /** @param {import("./types.js").Failure} error */
  const fail = (error) => failureReply({ adapter, harness, nativeEvent, retry: recovery?.retry ?? null, error,
    guardlessInputTooLarge: guardlessVerified, diagnostics: diagnosticsFor(diagnostics) });
  /** @type {ReturnType<typeof budgetFor>} */
  let budget;
  try { budget = budgetFor({ harness, nativeEvent, outerMs }); }
  catch (caught) { return fail(/** @type {import('./types.js').Failure} */ (caught)); }
  const capability = adapter.replies[nativeEvent] ?? NONE;
  const workDeadline = start + budget.totalMs - budget.reserveMs;
  const childEnv = deps.env ?? process.env;
  // process.cwd() throws when the harness started relay in a since-deleted directory; read it
  // inside the guarded block so that failure refuses like any other.
  let invokingCwd = /** @type {string} */ ('');
  // An installed entry names its file, so the hook environment decides nothing about
  // policy. State paths are only needed for publication, where failure is diagnostic.
  const statePaths = () => deps.paths ?? defaultPaths(deps.env ?? process.env);
  let paths = /** @type {import("./types.js").Paths|null} */ (null), agyAppDataDir = /** @type {string|null|undefined} */ (undefined);
  /** @type {import("./types.js").HookEvent} */
  let event;
  /** @type {string[]} */
  let searchPath = [];
  /** @type {import("./types.js").Subscriber[]} */
  let guards = [];
  /** @type {import("./types.js").Subscriber[]} */
  let notices = [];
  /** @type {import("./types.js").Subscriber[]} */
  let observers = [];
  /** @type {import("./types.js").Event|null} */
  let registryEvent = null;
  /** @type {import("./types.js").Failure|null} */
  let registryError = null;
  try {
    const subscribersPath = subscriberFile(request);
    invokingCwd = deps.invokingCwd ?? process.cwd();
    const config = await bounded(() => loadConfig({ subscribersPath }), { clock, deadline: workDeadline }, 'subscriber configuration did not load before the deadline');
    searchPath = config.searchPath;
    const binding = { harness, kind: hookEvent.kind, nativeEvent };
    const required = config.subscribers.filter((s) => s.purpose !== 'addressed-delivery');
    checkBudget({ ...config, subscribers: required }, budget, binding);
    let optionalFits = true;
    try { checkBudget(config, budget, binding); }
    catch {
      optionalFits = false;
      diagnostics.push(`ADDRESSED_DELIVERY_FAILED: ${nativeEvent} DEADLINE_EXCEEDED`);
    }
    guardlessVerified = !hasConfiguredGuard(config, harness, hookEvent.kind, nativeEvent);
    let raw;
    if (recovery === null) raw = await readInput(input, { clock, deadline: Math.min(workDeadline, start + budget.inputMs) });
    else if (recovery.raw === null) throw relayError(recovery.errorCode ?? 'INVALID_INPUT', recovery.errorMessage ?? 'native input could not be read within the recovery bound');
    else raw = recovery.raw;
    event = normalizeHookEvent(harness, nativeEvent, raw, { invokingCwd });
    // agy Stop reaches its policy even when registry identity is unusable; publication is then skipped
    // with a diagnostic. Every other event without a usable registry event fails as before.
    try { registryEvent = registryEventFor(event); }
    catch (caught) { if (harness !== 'agy' || nativeEvent !== 'Stop') throw caught; registryError = /** @type {import('./types.js').Failure} */ (caught); }
    if (harness === 'agy' && registryEvent !== null) agyAppDataDir = applyOptions.agyAppDataDir === undefined ? appDataDirFromPayload(raw, registryEvent.sessionId) : applyOptions.agyAppDataDir;
    if (registryEvent?.background === null) diagnostics.push('BACKGROUND_UNREADABLE: background_tasks is not a list of {type, status} entries');
    const matching = matchSubscribers(config, event);
    guards = matching.filter((subscriber) => subscriber.role === 'guard' && (optionalFits || subscriber.purpose === undefined));
    notices = matching.filter((subscriber) => subscriber.role === 'notice');
    observers = matching.filter((subscriber) => subscriber.role === 'observer');
  } catch (caught) { return fail(/** @type {import('./types.js').Failure} */ (caught)); }
  // Built-in Claude provenance runs before any subscriber and independently of publication, within
  // its own slice of the work deadline so a hung write cannot hold the rest; its failures are
  // advisory diagnostics. Subscriber children of Claude events receive the same two variables.
  let launchEnv = childEnv;
  if (harness === 'claude-code') {
    const prepare = deps.provenance ?? prepareClaudeProvenance;
    try {
      const provenance = await bounded(() => prepare({ event, env: childEnv }), { clock, deadline: Math.min(workDeadline, clock() + PROVENANCE_MS) }, 'provenance effects did not finish within their budget');
      diagnostics.push(...provenance.diagnostics);
      if (provenance.values !== null) launchEnv = { ...childEnv, ...provenance.values };
    } catch (caught) {
      const timedOut = /** @type {{code?: unknown}} */ (caught)?.code === 'DEADLINE_EXCEEDED';
      diagnostics.push(`PROVENANCE_WRITE_FAILED: ${nativeEvent} ${timedOut ? 'deadline' : 'unexpected'}`);
      launchEnv = { ...childEnv, TASKS_AGENT: 'claude-code', TASKS_MODEL: '' };
    }
  }
  // The native session is optional evidence: without it, parent-pipe loss and the absolute
  // deadline still bound subscriber lifetime, so its absence never refuses admission.
  /** @type {import('./types.js').Handle|null|undefined} */
  let cachedSessionHandle;
  const sessionHandle = () => {
    if (cachedSessionHandle !== undefined) return cachedSessionHandle;
    let handle = null;
    try { const pid = (applyOptions.resolveSessionPid ?? ((/** @type {import("./types.js").Adapter} */ a) => a.resolveSessionPid()))(adapter);
      if (pid !== null && pid !== undefined) handle = (applyOptions.processOps ?? createProcessOps()).handleOf(pid); } catch {}
    if (handle === null) diagnostics.push('SESSION_HANDLE_UNAVAILABLE: native session ancestry is unavailable; parent-pipe loss and the absolute deadline bound subscriber lifetime');
    cachedSessionHandle = handle;
    return handle;
  };
  /** The in-process pending lookup for this event's exact binding; injectable for tests.
   * @param {number} deadline @returns {Promise<import('./delivery/presenter.js').LookupOutcome>} */
  const lookup = async (deadline) => {
    const handle = sessionHandle(), identity = event.identity.status === 'valid' ? event.identity.value : null;
    if (handle === null || identity === null) return 'unavailable';
    // The service client loads only here, on a routed mid-turn event, never on the ordinary hook path.
    let socketPath, connect;
    try {
      const [{ servePaths }, client] = await Promise.all([import('./serve/socket-path.js'), import('./serve/client.js')]);
      socketPath = servePaths((paths ??= statePaths()).stateDir).socketPath; connect = client.connectSocket;
    } catch { return 'unavailable'; }
    return (deps.lookupPending ?? lookupPending)({ connect, socketPath, actor: { agentId: identity.agentId, process: handle }, boundary: 'mid-turn', deadline });
  };
  const { launch, close, started } = launcher({ cwd: event.cwd, searchPath, env: launchEnv, clock, workDeadline, supervise, sessionHandle, diagnostics,
    recordDir: () => { try { return join((paths ??= statePaths()).stateDir, 'children'); } catch { return null; } } });
  /** @type {import("./types.js").Output} */
  let outcome;
  try { outcome = await deliver(); }
  finally { await finishSupervisor(); }

  async function finishSupervisor() {
    const closed = await close();
    if (closed?.cleanup === 'failed') diagnostics.push('CONTAINMENT_FAILED: the dispatch supervisor did not finish cleanup');
    return closed;
  }
  // deliver() leaves the dispatch's diagnostics out of its stderr; they are appended here, after
  // the supervisor has closed, so a cleanup failure is reported on every path.
  return { ...outcome, stderr: `${outcome.stderr}${lines(diagnosticsFor(diagnostics))}` };

  /** @returns {Promise<import("./types.js").Output>} */
  async function deliver() {
    const { denial, optionalDenial, error, contexts: guardContexts, optionalContexts, failures } = await runGuards(guards, event, capability,
      { clock, workDeadline, optionalDeadline: workDeadline - budget.registryMs, launch, started, sessionHandle, lookup }, diagnostics);
    if (denial !== null) {
      for (const failure of failures) diagnostics.push(describe(failure));
      return failureReply({ adapter, harness, nativeEvent, explicitDenial: denial, diagnostics: [] });
    }
    if (error) {
      for (const failure of failures.slice(1)) diagnostics.push(describe(failure));
      return failureReply({ adapter, harness, nativeEvent, retry: recovery?.retry ?? null, error, diagnostics: [] });
    }
    if (optionalDenial !== null && (await finishSupervisor())?.cleanup === 'complete') {
      return failureReply({ adapter, harness, nativeEvent, explicitDenial: optionalDenial, diagnostics: [] });
    }
    const noticeContexts = await runNotices(notices, event, { clock, workDeadline, launch, since: start }, diagnostics);
    let combined;
    try { combined = combineContext(guardContexts, noticeContexts.map((n) => n.context), { optional: optionalContexts }); }
    catch (caught) { return failureReply({ adapter, harness, nativeEvent, retry: recovery?.retry ?? null, error: /** @type {import('./types.js').Failure} */ (caught), diagnostics: [] }); }
    for (const index of combined.dropped) diagnostics.push(`NOTICE_DROPPED: ${noticeContexts[index].name} ${nativeEvent} context does not fit the remaining ${CONTEXT_LIMIT}-character allowance`);
    for (const name of combined.optionalDropped) diagnostics.push(`ADDRESSED_CONTEXT_DROPPED: ${name} ${nativeEvent}`);
    // Publication is awaited, never raced: its deadline is checked before admission, carried through
    // lock acquisition and checked again before commit inside applyEvent, so no mutation runs on after
    // this dispatch reports a deadline failure.
    let result = null, published = registryEvent === null && registryError === null;
    /** @type {import("./types.js").RegistryAccess} */
    let access = NOT_REQUESTED;
    if (registryError !== null) { diagnostics.push(`registry: ${describe(registryError)}`); access = { status: 'unavailable', code: String(registryError.code ?? 'INVALID_INPUT') }; }
    if (registryEvent !== null) {
      const deadline = Math.min(workDeadline, clock() + budget.registryMs);
      try {
        paths ??= statePaths();
        if (clock() >= deadline) throw relayError('DEADLINE_EXCEEDED', 'registry publication was not admitted before its deadline');
        // The publication is raced against its deadline only until it asks to commit. Once this
        // dispatch reports the deadline it refuses that commit, so stalled work can never write
        // later; a commit admitted before the deadline is awaited.
        let reported = false, committing = false;
        const admitCommit = () => { if (reported) return false; committing = true; return true; };
        const work = apply(registryEvent, { ...applyOptions, ...(agyAppDataDir === undefined ? {} : { agyAppDataDir }), ...(applyOptions.env === undefined ? { env: deps.env ?? process.env } : {}), paths: /** @type {import("./types.js").Paths} */ (paths), clock, deadline, admitCommit });
        /** @type {NodeJS.Timeout|undefined} */
        let timer;
        const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(EXPIRED), Math.max(0, deadline - clock())); });
        const first = await Promise.race([work, expired]).finally(() => clearTimeout(timer));
        if (first === EXPIRED && !committing) { reported = true; work.catch(() => {}); throw relayError('DEADLINE_EXCEEDED', 'registry publication did not finish before the deadline'); }
        result = first === EXPIRED ? await work : /** @type {import("./types.js").RegistryResult} */ (first);
        for (const diagnostic of result.diagnostics) diagnostics.push(`${diagnostic.code}: ${diagnostic.message}${diagnostic.agentId ? ` (${diagnostic.agentId})` : ''}`);
        if (clock() > deadline) throw relayError('DEADLINE_EXCEEDED', 'registry publication did not finish before the deadline');
        published = true; access = accessFor(result);
      } catch (caught) { const cause = /** @type {import('./types.js').Failure} */ (caught); diagnostics.push(`registry: ${describe(cause)}`); access = { status: 'unavailable', code: String(cause.code ?? 'IO_ERROR') }; }
    }
    // A snapshot observer needs an authoritative position: the publication, or for an event with no
    // registry effect a read under the lock that mutates nothing. Occurrence observers never wait
    // for the registry and run whatever happened to it.
    let snapshotAccess = access, authoritativeOk = registryEvent !== null && published;
    if (registryEvent === null && registryError === null && observers.some((o) => o.registry === 'snapshot')) {
      const deadline = Math.min(workDeadline, clock() + budget.registryMs);
      try {
        paths ??= statePaths();
        const snapshot = await readAuthoritative({ paths: /** @type {import("./types.js").Paths} */ (paths), clock, deadline });
        snapshotAccess = snapshot === null ? { status: 'unavailable', code: 'NO_SNAPSHOT' } : { status: 'ready', generation: snapshot.generation, revision: snapshot.revision };
        authoritativeOk = true;
      } catch (caught) { const cause = /** @type {import('./types.js').Failure} */ (caught); diagnostics.push(`registry: ${describe(cause)}`); snapshotAccess = { status: 'unavailable', code: String(cause.code ?? 'IO_ERROR') }; }
    }
    const hooked = event;
    /** @param {import("./types.js").Subscriber} observer */
    const accessOf = (observer) => observer.registry === 'snapshot' ? snapshotAccess : access;
    // A snapshot observer runs only after a successful authoritative step (publication or read);
    // an empty registry then reaches it as unavailable NO_SNAPSHOT, as reconciliation reports it.
    const eligible = observers.filter((observer) => observer.registry === 'occurrence' || authoritativeOk);
    for (const observer of observers) if (!eligible.includes(observer)) diagnostics.push(`SUBSCRIBER_SKIPPED: ${observer.name} skipped after registry failure`);
    await runObservers(eligible, (observer) => projectEnvelope(hooked, observer, accessOf(observer)), { clock, workDeadline, launch, started, nativeEvent }, diagnostics);
    const reply = adapter.encodeReply(nativeEvent, combined.context ? { decision: 'allow', context: combined.context } : { decision: 'allow' });
    // Harnesses read a reply's context only on exit 0, so a reply carrying context keeps exit 0 even
    // when publication failed; the failure stays on stderr.
    const failedExit = (!published || registryEvent?.background === null) && combined.context === undefined;
    return { stdout: reply.stdout, stderr: '', exitCode: failedExit ? (adapter.failureExitCode ?? 1) : reply.exitCode };
  }
}

// A hook invocation whose options failed to parse but which names a retry-escaping Stop: read its
// input with the recovery bound and answer by the Stop failure rule.
/** @param {{harness: string, nativeEvent: string, input: import("node:stream").Readable, error: import("./types.js").Failure}} request */
export async function stopUsageReply({ harness, nativeEvent, input, error }) {
  const adapter = adapterFor(harness);
  if (!retryEscapes(harness, nativeEvent)) throw error;
  const recovery = await readRecoveryInput(input, { harness, nativeEvent });
  return failureReply({ adapter, harness, nativeEvent, retry: recovery.retry, error: relayError('USAGE', error.message), diagnostics: [] });
}

/** @type {Supervise} */
// Loaded only when a dispatch admits a subscriber, so dispatches without one never pay for it.
const supervisorFactory = async ({ deadline, sessionHandle, recordDir, clock }) => (await import('./child-supervisor.js')).createChildSupervisor({ deadline, sessionHandle, recordDir, clock });

// relay reap: prune confirmed deaths, publish if changed, then tell reconcile observers to
// reread the snapshot. No event is fabricated and no guard runs. Loading and reaping errors
// propagate so the CLI reports them; observer failures are diagnostics. Afterwards, even when
// reconciliation failed, the supervisors' ownership records are inspected (never signalled);
// their diagnostics travel with a thrown error as error.recovery.
/** @param {{subscribersPath: string, outerMs?: number}} request @param {{clock?: () => number, loadConfig?: typeof loadSubscribers, run?: Runner, supervise?: Supervise, reap?: typeof reapRegistry, recover?: typeof import('./child-supervisor.js').recoverChildRecords, paths?: import("./types.js").Paths, env?: NodeJS.ProcessEnv, cwd?: string}} [deps] */
export async function reconcile(request, deps = {}) {
  const clock = deps.clock ?? performance.now.bind(performance), start = clock();
  const { loadConfig = loadSubscribers, reap = reapRegistry } = deps;
  const env = deps.env ?? process.env;
  const paths = deps.paths ?? defaultPaths(env);
  const { outerMs = 30000 } = request ?? {};
  const recover = deps.recover ?? (async (/** @type {Parameters<typeof import('./child-supervisor.js').recoverChildRecords>[0]} */ options) => (await import('./child-supervisor.js')).recoverChildRecords(options));
  const supervise = deps.supervise ?? (deps.run ? injected(deps.run) : supervisorFactory);
  const budget = budgetFor({ outerMs }), workDeadline = start + budget.totalMs - budget.reserveMs, diagnostics = /** @type {string[]} */ ([]);
  const recordDir = join(paths.stateDir, 'children'), cursorPath = join(recordDir, '.cursor');
  /** @type {{launch: Launch, close: () => Promise<{cleanup: 'complete'|'failed'}|null>, started: () => boolean}|null} */
  let launching = null;
  try {
    const subscribersPath = subscriberFile(request);
    const config = await bounded(() => loadConfig({ subscribersPath }), { clock, deadline: workDeadline }, 'subscriber configuration did not load before the deadline');
    const observers = checkBudget(config, budget, { kind: RECONCILE });
    const deadline = Math.min(workDeadline, clock() + budget.registryMs);
    const result = await bounded(() => reap({ paths, clock, deadline }), { clock, deadline }, 'registry reap did not finish before the deadline');
    const cwd = deps.cwd ?? process.cwd();
    launching = launcher({ cwd, searchPath: config.searchPath, env, clock, workDeadline, supervise, sessionHandle: () => null, recordDir: () => recordDir, diagnostics });
    await runObservers(observers, (observer) => reconcileEnvelope(observer, result), { clock, workDeadline, launch: launching.launch, started: launching.started, nativeEvent: RECONCILE }, diagnostics);
    return { result, diagnostics };
  } catch (error) {
    Object.assign(/** @type {object} */ (error), { recovery: diagnostics });
    throw error;
  } finally {
    const closed = await launching?.close();
    if (closed?.cleanup === 'failed') diagnostics.push('CONTAINMENT_FAILED: the reconcile supervisor did not finish cleanup');
    try {
      let cursor = null;
      try { cursor = (await fs.readFile(cursorPath, 'utf8')).trim() || null; } catch {}
      const recovered = await recover({ dir: recordDir, cursor, deadline: start + budget.totalMs, clock });
      diagnostics.push(...recovered.incidents);
      if (recovered.nextCursor === null) await fs.rm(cursorPath, { force: true });
      else await fs.writeFile(cursorPath, `${recovered.nextCursor}\n`, { mode: 0o600 });
    } catch (caught) { diagnostics.push(`CLEANUP_INCIDENT: ownership records unreadable: ${describe(/** @type {import('./types.js').Failure} */ (caught))}`); }
  }
}
