// @ts-check
// HookQualification (schema 2): the proof an installer needs before it writes a dispatch binding.
// Build results (failure, cleanup, latency, policy equivalence) are keyed by relay commit,
// composition digest and platform; contract blocks (what a harness version does with hooks) by
// harness version and session mode, each cell one observation. Install merges the committed
// record with the host contract store (src/qualification/store.js) and resolves each contract
// check per route, carrying the latest observed version forward with a warning. Distinct from the
// schema-1 capability/ask-route evidence record (capabilities.js). See docs/adapters.md
// ("Route qualification").
import { adapterFor, hookEventOf } from '../adapters/index.js';
import { CONTEXT_LIMIT } from '../adapters/reply.js';
import { retryEscapes } from '../dispatch-failure.js';
import { budgetFor, checkBudget } from '../subscribers.js';
import { relayError } from '../protocol.js';
import { AT, HARNESSES } from './qualification-vocabulary.js';

/** Checks that depend on relay and the subscriber composition: keyed by relay commit, digest and platform. */
export const BUILD_CHECKS = Object.freeze(['failure', 'cleanup', 'latency', 'policyEquivalence']);
/** Checks that depend on the harness version and session mode: observed by the contract probe. */
export const CONTRACT_CHECKS = Object.freeze(['selection', 'decode', 'nativeReply', 'liveDelivery', 'retryFlag', 'outerFailure']);
export const QUALIFICATION_CHECKS = Object.freeze([...CONTRACT_CHECKS, ...BUILD_CHECKS]);
export const BUILD_STATUSES = Object.freeze(['passed', 'unknown', 'unavailable', 'unsupported', 'not-applicable']);
/** passed: observed to hold; drift: observed to fail; unknown: the run could not establish it; not-applicable: the mode cannot show it. */
export const CONTRACT_STATUSES = Object.freeze(['passed', 'drift', 'unknown', 'not-applicable']);
export const QUALIFICATION_ROLES = Object.freeze(['guard', 'notice', 'observer', 'registry']);
const KEYS = ['schema', 'harness', 'build', 'contract', 'note'];
const BUILD_KEYS = ['relayCommit', 'configDigest', 'platform', 'note', 'routes'];
const BUILD_ROUTE_KEYS = ['event', 'role', 'outerMs', 'cases', ...BUILD_CHECKS];
const BLOCK_KEYS = ['version', 'sessionMode', 'platform', 'relayCommit', 'note', 'routes'];
const CONTRACT_ROUTE_KEYS = ['event', 'role', 'cases', 'contextLimit', ...CONTRACT_CHECKS];
const OWNER = /^[a-z][a-z0-9]*-[0-9a-f]{6}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const VERSION = /^(0|[1-9]\d*)(\.(0|[1-9]\d*))*$/;
const EVIDENCE_LIMIT = 4096;

/** @param {unknown} value @returns {value is Record<string, any>} */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @type {(message: string) => never} */
const invalid = (message) => { throw relayError('INVALID_QUALIFICATION', `invalid qualification: ${message}`); };
/** @type {(message: string) => never} */
const unqualified = (message) => { throw relayError('UNQUALIFIED_ROUTE', message); };
/** @param {Record<string, any>} value @param {string[]} keys @param {string} where */
const only = (value, keys, where) => { const extra = Object.keys(value).find((key) => !keys.includes(key)); if (extra !== undefined) invalid(`${where} has unexpected field ${JSON.stringify(extra)}`); };

/**
 * The checks a route must pass. Not-applicable is allowed only by these rules: retryFlag off an
 * event whose infrastructure failure refuses only on its first attempt (Claude Code and Codex Stop,
 * and SubagentStop where it can refuse), for every role, since relay's own failure refuses there
 * whatever subscribers run; cleanup and policyEquivalence for a registry writer, which starts no
 * subscriber and carries no policy. A contract check a route requires may still be observed
 * not-applicable where the session mode cannot show it.
 * @param {string} harness @param {{event: string, role: string}} route @returns {string[]}
 */
export function applicableChecks(harness, { event, role }) {
  const nativeEvent = event.split(':', 1)[0];
  return QUALIFICATION_CHECKS.filter((check) => {
    if (check === 'retryFlag') return retryEscapes(harness, nativeEvent);
    if (check === 'cleanup' || check === 'policyEquivalence') return role !== 'registry';
    return true;
  });
}

/** Whether a route replies through a native context channel, and so needs a qualified limit. @param {import("../types.js").Adapter} adapter @param {string} event @param {string} role */
const usesContext = (adapter, event, role) => (role === 'notice' || role === 'guard') && adapter.replies[event.split(':', 1)[0]]?.context === true;

/**
 * Orders harness versions numerically, segment by segment (missing segments are 0): negative when
 * `a` is earlier. Versions that are not dotted decimal numbers have no order and refuse.
 * @param {string} a @param {string} b
 */
export function compareVersions(a, b) {
  for (const value of [a, b]) if (typeof value !== 'string' || !VERSION.test(value)) invalid(`harness version ${JSON.stringify(value)} is not a dotted decimal version`);
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const delta = (x[i] ?? 0) - (y[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/** @param {unknown} evidence @param {string} where @param {boolean} needed */
function parseEvidence(evidence, where, needed) {
  if (!Array.isArray(evidence) || evidence.some((item) => typeof item !== 'string' || !item.trim() || item.length > EVIDENCE_LIMIT)) invalid(`${where} evidence must be nonempty strings`);
  if (needed && !evidence.length) invalid(`${where} needs evidence`);
}
/** @param {unknown} owner @param {string} where */
const parseOwner = (owner, where) => { if (owner !== undefined && (typeof owner !== 'string' || !OWNER.test(owner))) invalid(`${where} owner must be a task id`); };
/** @param {unknown} cases @param {string} where */
function parseCases(cases, where) {
  if (!Array.isArray(cases) || cases.some((item) => typeof item !== 'string' || !TOKEN.test(item)) || new Set(cases).size !== cases.length) invalid(`${where} cases must be unique tokens`);
  return /** @type {string[]} */ (cases);
}

/** @param {unknown} value @param {string} where @param {boolean} required @param {string} [exemption] why the check is not required, when the reason is not the role and event */
function parseBuildCheck(value, where, required, exemption = 'this role and event') {
  if (!object(value)) invalid(`${where} must be {status, evidence[], owner?}`);
  only(value, ['status', 'evidence', 'owner'], where);
  if (!BUILD_STATUSES.includes(value.status)) invalid(`${where} status must be one of ${BUILD_STATUSES.join(', ')}, not ${JSON.stringify(value.status)}`);
  parseEvidence(value.evidence, where, value.status !== 'not-applicable');
  parseOwner(value.owner, where);
  if ((value.status === 'not-applicable') === required) invalid(required ? `${where} cannot be not-applicable for this role and event` : `${where} must be not-applicable for ${exemption}`);
  if (!['passed', 'not-applicable'].includes(value.status) && !value.owner) invalid(`${where} ${value.status} needs an owner`);
}

/**
 * One contract cell: an observation at its block's version and mode. A stored cell is never
 * carried; install derives carried cells.
 * @param {unknown} value @param {string} where @param {boolean} required
 */
function parseContractCheck(value, where, required) {
  if (!object(value)) invalid(`${where} must be {status, at, evidence[], owner?}`);
  if (value.status === 'carried' || 'provenance' in value || 'from' in value) invalid(`${where} is carried; a stored cell is always an observation (install derives carried cells)`);
  only(value, ['status', 'at', 'evidence', 'owner'], where);
  if (!CONTRACT_STATUSES.includes(value.status)) invalid(`${where} status must be one of ${CONTRACT_STATUSES.join(', ')}, not ${JSON.stringify(value.status)}`);
  if (typeof value.at !== 'string' || !AT.test(value.at) || Number.isNaN(Date.parse(value.at))) invalid(`${where} at must be a UTC date or time (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)`);
  parseEvidence(value.evidence, where, value.status !== 'not-applicable');
  parseOwner(value.owner, where);
  if (!required && value.status !== 'not-applicable') invalid(`${where} must be not-applicable for this role and event`);
}

/** @param {unknown} value @param {string} where @param {import("../types.js").Adapter} adapter */
function parseRouteIdentity(value, where, adapter) {
  if (!object(value)) invalid(`${where} must be an object`);
  try { hookEventOf(adapter, value.event); } catch { invalid(`${where} has unsupported event ${JSON.stringify(value.event)}`); }
  if (!QUALIFICATION_ROLES.includes(value.role)) invalid(`${where} has unsupported role ${JSON.stringify(value.role)}`);
  return /** @type {Record<string, any>} */ (value);
}

/** @param {string} harness @param {unknown} value @param {string} where @returns {import("../types.js").BuildEntry} */
function parseBuildEntry(harness, value, where) {
  if (!object(value)) invalid(`${where} must be an object`);
  only(value, BUILD_KEYS, where);
  if (typeof value.relayCommit !== 'string' || !/^[0-9a-f]{40}$/.test(value.relayCommit)) invalid(`${where} relayCommit must be a full 40-hex commit`);
  // null: the result names no measured composition, so it can never match an installation.
  if (value.configDigest !== null && (typeof value.configDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.configDigest))) invalid(`${where} configDigest must be a sha256 hex digest or null`);
  if (typeof value.platform !== 'string' || !TOKEN.test(value.platform)) invalid(`${where} platform must be a nonempty token`);
  if (value.note !== undefined && (typeof value.note !== 'string' || !value.note.trim() || value.note.length > EVIDENCE_LIMIT)) invalid(`${where} note must be a nonempty string`);
  if (!Array.isArray(value.routes)) invalid(`${where} routes must be an array`);
  const adapter = adapterFor(harness), seen = new Set();
  for (const route of value.routes) {
    const row = parseRouteIdentity(route, `${where} route`, adapter), name = `${where} ${row.event} ${row.role}`;
    only(row, BUILD_ROUTE_KEYS, name);
    if (!Number.isInteger(row.outerMs) || row.outerMs < 1000 || row.outerMs % 1000 !== 0) invalid(`${name} outerMs must be positive whole seconds in milliseconds`);
    parseCases(row.cases, name);
    const key = `${row.event}\0${row.role}\0${row.outerMs}`;
    if (seen.has(key)) invalid(`${where} has a duplicate route (${row.event},${row.role},${row.outerMs})`);
    seen.add(key);
    const required = applicableChecks(harness, /** @type {{event: string, role: string}} */ (row));
    for (const check of BUILD_CHECKS) {
      // Latency times a composition against its native baseline; an entry that names none has
      // nothing to time, and since it matches no installation no later run could fill the cell.
      if (check === 'latency' && value.configDigest === null) parseBuildCheck(row[check], `${name} ${check}`, false, 'an entry that names no composition');
      else parseBuildCheck(row[check], `${name} ${check}`, required.includes(check));
    }
    if (row.latency.status === 'passed' && !row.cases.length) invalid(`${name} passed latency must name the matcher cases it covered`);
  }
  return /** @type {import("../types.js").BuildEntry} */ (value);
}

/**
 * Validates one contract block for this harness: a record's, or one observation in the host store.
 * @param {string} harness @param {unknown} value @param {string} [where] @returns {import("../types.js").ContractBlock}
 */
export function parseContractBlock(harness, value, where = 'contract block') {
  if (!HARNESSES.includes(harness)) invalid(`unsupported harness ${JSON.stringify(harness)}`);
  if (!object(value)) invalid(`${where} must be an object`);
  only(value, BLOCK_KEYS, where);
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) invalid(`${where} version must be a dotted decimal harness version`);
  for (const key of ['sessionMode', 'platform']) if (typeof value[key] !== 'string' || !TOKEN.test(value[key])) invalid(`${where} ${key} must be a nonempty token`);
  if (typeof value.relayCommit !== 'string' || !/^[0-9a-f]{40}$/.test(value.relayCommit)) invalid(`${where} relayCommit must be the full 40-hex commit the probe ran`);
  if (value.note !== undefined && (typeof value.note !== 'string' || !value.note.trim() || value.note.length > EVIDENCE_LIMIT)) invalid(`${where} note must be a nonempty string`);
  if (!Array.isArray(value.routes)) invalid(`${where} routes must be an array`);
  const adapter = adapterFor(harness), seen = new Set(), at = `${where} ${value.version} ${value.sessionMode}`;
  for (const route of value.routes) {
    const row = parseRouteIdentity(route, `${at} route`, adapter), name = `${at} ${row.event} ${row.role}`;
    only(row, CONTRACT_ROUTE_KEYS, name);
    if (row.contextLimit !== null && (!Number.isInteger(row.contextLimit) || row.contextLimit < 1)) invalid(`${name} contextLimit must be a positive integer or null`);
    parseCases(row.cases, name);
    const key = `${row.event}\0${row.role}`;
    if (seen.has(key)) invalid(`${at} has a duplicate route (${row.event},${row.role})`);
    seen.add(key);
    const required = applicableChecks(harness, /** @type {{event: string, role: string}} */ (row));
    for (const check of CONTRACT_CHECKS) parseContractCheck(row[check], `${name} ${check}`, required.includes(check));
    if (row.selection.status === 'passed' && !row.cases.length) invalid(`${name} passed selection must name the matcher cases it observed`);
  }
  return /** @type {import("../types.js").ContractBlock} */ (value);
}

/** @param {unknown} value @returns {import("../types.js").HookQualification} */
export function validateQualification(value) {
  if (object(value) && value.schema === 1) {
    invalid('schema 1 is no longer read; migrate the record to schema 2: move failure, cleanup, latency and policyEquivalence into build entries keyed by relayCommit, configDigest and platform, and the version- and mode-keyed checks into contract blocks whose cells each record the time they were observed (docs/adapters.md, "Route qualification")');
  }
  if (!object(value) || value.schema !== 2) invalid('expected schema 2');
  only(value, KEYS, 'the record');
  if (!HARNESSES.includes(value.harness)) invalid(`unsupported harness ${JSON.stringify(value.harness)}`);
  if (value.note !== undefined && (typeof value.note !== 'string' || !value.note.trim() || value.note.length > EVIDENCE_LIMIT)) invalid('note must be a nonempty string');
  if (!Array.isArray(value.build) || !Array.isArray(value.contract)) invalid('build and contract must be arrays');
  value.build.forEach((entry, i) => parseBuildEntry(value.harness, entry, `build[${i}]`));
  const blocks = new Set();
  value.contract.forEach((block, i) => {
    const parsed = parseContractBlock(value.harness, block, `contract[${i}]`), key = `${parsed.version}\0${parsed.sessionMode}\0${parsed.platform}`;
    if (blocks.has(key)) invalid(`duplicate contract block (${parsed.version},${parsed.sessionMode},${parsed.platform})`);
    blocks.add(key);
  });
  return /** @type {import("../types.js").HookQualification} */ (value);
}

/** @param {string} text @returns {import("../types.js").HookQualification} */
export function parseQualification(text) {
  let value;
  try { value = JSON.parse(text); } catch { invalid('not JSON'); }
  return validateQualification(value);
}

const CONCLUSIVE = ['passed', 'drift', 'not-applicable'];
/**
 * The committed record merged with the host store's observations. For each (version, mode,
 * platform, route, check) the merged cell is the most recent conclusive observation (passed,
 * drift or not-applicable) by `at`, whichever source holds it; unknown only when none is
 * conclusive. An inconclusive rerun therefore never replaces a conclusive observation. Ties go to
 * the host store, then to the later observation.
 * @param {import("../types.js").HookQualification} qualification @param {import("../types.js").ContractBlock[]} observations
 * @returns {import("../types.js").MergedQualification}
 */
export function mergeQualification(qualification, observations) {
  /** @type {Map<string, import("../types.js").ContractObservation & {order: number}>} */
  const chosen = new Map();
  const sources = [...qualification.contract.map((block) => ({ block, source: /** @type {const} */ ('record') })),
    ...observations.map((block) => ({ block, source: /** @type {const} */ ('store') }))];
  let order = 0;
  for (const { block, source } of sources) {
    for (const route of block.routes) {
      for (const check of CONTRACT_CHECKS) {
        const cell = route[/** @type {keyof import("../types.js").ContractChecks} */ (check)];
        const next = { version: block.version, sessionMode: block.sessionMode, platform: block.platform, relayCommit: block.relayCommit, event: route.event, role: route.role,
          check, cell, cases: route.cases, contextLimit: route.contextLimit, source, order: order++ };
        const key = [block.version, block.sessionMode, block.platform, route.event, route.role, check].join('\0'), current = chosen.get(key);
        const rank = (/** @type {typeof next} */ o) => [CONCLUSIVE.includes(o.cell.status) ? 1 : 0, Date.parse(o.cell.at), o.order];
        const better = !current || (() => { const [a, b] = [rank(next), rank(current)]; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; })();
        if (better) chosen.set(key, next);
      }
    }
  }
  return { harness: qualification.harness, build: qualification.build, cells: [...chosen.values()].map(({ order: _, ...cell }) => cell) };
}

/**
 * Resolves one contract check for one route by walking the merged cells from the installed version
 * down through earlier versions of the same harness, mode and platform: passed or not-applicable
 * at the installed version is observed; drift refuses; unknown or no cell continues; an earlier
 * passed (or not-applicable) is carried from that version.
 * @param {import("../types.js").MergedQualification} merged @param {{event: string, role: string}} route @param {string} check
 * @param {import("../types.js").QualificationTarget} target
 * @returns {{ok: true, resolved: import("../types.js").ResolvedCheck, observation: import("../types.js").ContractObservation}|{ok: false, reason: string}}
 */
function resolveCheck(merged, route, check, target) {
  const cells = merged.cells.filter((o) => o.check === check && o.event === route.event && o.role === route.role && o.sessionMode === target.mode
    && o.platform === target.platform && compareVersions(o.version, target.version) <= 0).sort((a, b) => compareVersions(b.version, a.version));
  /** @type {import("../types.js").ContractObservation|null} */
  let unknown = null;
  for (const observation of cells) {
    const { cell, version } = observation;
    if (cell.status === 'drift') return { ok: false, reason: `${check} drifted at ${version} (${cell.at}): ${cell.evidence.join('; ')}` };
    if (cell.status === 'unknown') { unknown ??= observation; continue; }
    const provenance = compareVersions(version, target.version) === 0 ? 'observed' : 'carried';
    return { ok: true, observation, resolved: { status: /** @type {'passed'|'not-applicable'} */ (cell.status), provenance, from: { version, at: cell.at } } };
  }
  const why = unknown ? `${unknown.cell.owner ? `owner ${unknown.cell.owner}, ` : ''}${unknown.version} (${unknown.cell.at}): ${unknown.cell.evidence.join('; ')}` : 'no observation at this or an earlier version';
  return { ok: false, reason: `${check} is unknown at ${target.version} ${target.mode}: ${why}` };
}

/** @param {import("../types.js").MergedQualification} merged @param {import("../types.js").QualificationTarget} target @param {string} name */
function buildEntries(merged, target, name) {
  const entries = merged.build.filter((e) => e.platform === target.platform && e.relayCommit === target.relayCommit && e.configDigest === target.configDigest);
  if (entries.length) return entries;
  const commit = merged.build.filter((e) => e.relayCommit === target.relayCommit), digest = commit.filter((e) => e.configDigest === target.configDigest);
  if (!commit.length) unqualified(`unqualified route ${name}: no build result at the installation's relayCommit ${target.relayCommit ?? 'unknown'} (the record has ${[...new Set(merged.build.map((e) => e.relayCommit))].join(', ') || 'none'})`);
  if (!digest.length) unqualified(`unqualified route ${name}: no build result for the installation's configDigest ${target.configDigest} at relayCommit ${target.relayCommit}`);
  return unqualified(`unqualified route ${name}: no build result on the installation's platform ${target.platform} at relayCommit ${target.relayCommit} and configDigest ${target.configDigest}`);
}

/**
 * Why a build route does not fill this binding, or null when it does.
 * @param {string} harness @param {import("../types.js").BuildRoute} entry @param {{event: string, role: string, outerMs: number}} route @param {string[]} cases
 */
function buildFailure(harness, entry, route, cases) {
  const required = applicableChecks(harness, route);
  for (const check of BUILD_CHECKS.filter((c) => required.includes(c))) {
    const result = entry[/** @type {keyof import("../types.js").BuildChecks} */ (check)];
    if (result.status !== 'passed') return `${check} is ${result.status}${result.owner ? ` (owner ${result.owner})` : ''}: ${result.evidence[0] ?? 'no reason recorded'}`;
  }
  const lines = entry.latency.evidence.filter((item) => /(?:^|\s)host=[A-Za-z0-9._-]+/.test(item));
  if (!lines.length) return 'latency names no passed host result (evidence naming host=NAME)';
  // Each host's result names the outer budget it was measured at. A composition's transport cost does
  // not grow with its outer deadline once admitted, so a smaller measured budget stands for the
  // binding's (whose admission install checks); a larger one never does.
  for (const line of lines) {
    const measured = /(?:^|\s)outerMs=(\d+)(?:\s|$)/.exec(line)?.[1];
    if (measured === undefined) return `latency evidence must name the outer budget it was measured at (outerMs=N): ${line}`;
    if (Number(measured) > route.outerMs) return `latency was measured at outerMs=${measured}, above the binding's ${route.outerMs}`;
  }
  const missing = cases.filter((item) => !entry.cases.includes(item));
  if (missing.length) return `latency covers cases [${entry.cases.join(', ')}], not ${missing.join(', ')}, a case of this binding at this version and mode`;
  return null;
}

/**
 * Qualifies one route for one installation, or throws UNQUALIFIED_ROUTE naming the missing proof.
 * The result names each contract check's provenance; a carried check names its source version.
 * @param {import("../types.js").MergedQualification} merged @param {{event: string, role: string, outerMs: number}} route
 * @param {import("../types.js").QualificationTarget} target
 * @returns {{event: string, role: string, outerMs: number, contextLimit: number|null, checks: Record<string, import("../types.js").ResolvedCheck>}}
 */
export function qualifyBinding(merged, route, target) {
  const harness = merged.harness, name = `(${harness},${route.event},${route.role},${route.outerMs})`;
  if (target.harness !== harness) unqualified(`unqualified route ${name}: the record is for ${harness}, the installation's harness is ${target.harness}`);
  const entries = buildEntries(merged, target, name);
  const required = applicableChecks(harness, route);
  /** @type {Record<string, import("../types.js").ResolvedCheck>} */
  const checks = {};
  /** @type {Record<string, import("../types.js").ContractObservation>} */
  const observations = {};
  for (const check of CONTRACT_CHECKS.filter((c) => required.includes(c))) {
    const result = resolveCheck(merged, route, check, target);
    if (!result.ok) unqualified(`unqualified route ${name}: ${result.reason}`);
    checks[check] = result.resolved; observations[check] = result.observation;
  }
  // A Stop that refuses on infrastructure failure, on a version that no longer sends the retry
  // flag, can keep a session from ending: its retry proof is never carried. relay's own failure
  // (dispatch-failure.js failureReply) refuses such an event whatever role runs on it, so the
  // rule holds for every route on it, not only guards.
  if (retryEscapes(harness, route.event.split(':', 1)[0])) {
    const retry = checks.retryFlag;
    if (retry.status !== 'passed' || retry.provenance !== 'observed') {
      unqualified(`unqualified route ${name}: a fail-closed ${route.event} route needs retryFlag passed, observed at ${target.version} ${target.mode}; it is ${retry.provenance === 'carried' ? `carried from ${retry.from.version} (${retry.from.at})` : retry.status}, so it waits for the contract probe at this version`);
    }
  }
  const cases = observations.selection.cases;
  const candidates = entries.flatMap((entry) => entry.routes).filter((r) => r.event === route.event && r.role === route.role && r.outerMs <= route.outerMs).sort((a, b) => b.outerMs - a.outerMs);
  if (!candidates.length) unqualified(`unqualified route ${name}: no build result ${name} at an outer budget no larger than ${route.outerMs} for relayCommit ${target.relayCommit} and configDigest ${target.configDigest}`);
  const failures = candidates.map((candidate) => buildFailure(harness, candidate, route, cases));
  if (!failures.includes(null)) unqualified(`unqualified route ${name}: ${failures[0]}`);
  let contextLimit = null;
  if (usesContext(adapterFor(harness), route.event, route.role)) {
    const limit = observations.liveDelivery.contextLimit;
    if (limit === null) unqualified(`unqualified route ${name}: contextLimit, the qualified native context limit, is missing from its delivery observation at ${checks.liveDelivery.from.version}`);
    if (limit < CONTEXT_LIMIT) unqualified(`unqualified route ${name}: native context limit ${limit} is below relay's ${CONTEXT_LIMIT}; relay cannot enforce a smaller limit`);
    contextLimit = limit;
  }
  return { event: route.event, role: route.role, outerMs: route.outerMs, contextLimit, checks };
}

/**
 * The routes each binding installs: one per role among the subscribers that match it, or one
 * registry route for a writer no subscriber matches.
 * @param {{harness: string, subscribers: import("../types.js").Subscribers, bindings: import("../types.js").Binding[]}} options
 */
export function requiredRoutes({ harness, subscribers, bindings }) {
  const adapter = adapterFor(harness);
  return bindings.flatMap((binding) => {
    const { kind } = hookEventOf(adapter, binding.event);
    const matching = checkBudget(subscribers, budgetFor({ harness, nativeEvent: binding.event, outerMs: binding.outerMs }), { harness, kind, nativeEvent: binding.event });
    // An addressed delivery subscriber still needs the Stop guard row. The config digest
    // pins its purpose and order within that composition.
    const roles = QUALIFICATION_ROLES.filter((role) => matching.some((subscriber) => subscriber.role === role));
    return (roles.length ? roles : ['registry']).map((role) => ({ event: binding.event, role, outerMs: binding.outerMs }));
  });
}

/**
 * Every named route must qualify for this installation against a merged record
 * (mergeQualification over the committed record and the host store's observations). For a
 * consumer that names its routes itself, for example from another relay runtime's
 * requiredRoutes. One warning per route admitted on a carried check, naming each check's source
 * version and date.
 * @param {{harness: string, qualification: import("../types.js").MergedQualification, routes: {event: string, role: string, outerMs: number}[],
 *   target: import("../types.js").QualificationTarget|undefined}} options
 * @returns {{routes: ReturnType<typeof qualifyBinding>[], warnings: string[]}}
 */
export function qualifyRoutes({ harness, qualification, routes, target }) {
  if (!target) throw relayError('INVALID_CONFIG', 'qualifying routes needs the installation identity');
  if (qualification.harness !== harness) unqualified(`qualification is for ${qualification.harness}, the installation is ${harness}`);
  const admitted = routes.map((route) => qualifyBinding(qualification, route, target));
  const warnings = admitted.flatMap((route) => {
    const carried = Object.entries(route.checks).filter(([, check]) => check.provenance === 'carried');
    if (!carried.length) return [];
    return [`route (${harness},${route.event},${route.role},${route.outerMs}) at ${harness} ${target.version} ${target.mode} is admitted on carried evidence: ${carried.map(([check, { from }]) => `${check} from ${from.version} (${from.at})`).join(', ')}; the contract probe has not observed these checks at this version`];
  });
  return { routes: admitted, warnings };
}

/**
 * Every route the selected bindings install must qualify for this installation, against the
 * committed record merged with the host store's observations: requiredRoutes, then qualifyRoutes.
 * @param {{harness: string, subscribers: import("../types.js").Subscribers, bindings: import("../types.js").Binding[],
 *   qualification: import("../types.js").HookQualification|null, observations?: import("../types.js").ContractBlock[], target: import("../types.js").QualificationTarget|undefined}} options
 */
export function qualifyInstall({ harness, subscribers, bindings, qualification, observations = [], target }) {
  if (qualification === null) unqualified(`installing ${harness} hook routes needs a HookQualification record (--qualification); static encoder support is not route proof`);
  const { routes, warnings } = qualifyRoutes({ harness, qualification: mergeQualification(qualification, observations), routes: requiredRoutes({ harness, subscribers, bindings }), target });
  return { events: bindings.map((binding) => binding.event), routes, warnings };
}
