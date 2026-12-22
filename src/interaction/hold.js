// @ts-check
// The quiet-host hold's durable state and bounds, and the primitives every hold shares. broadcast.js holds the
// broadcast purposes; lifecycle.js picks between the two by purpose.
import { isDeepStrictEqual } from 'node:util';
import { isAddressedAgentId, validateMember } from '../identity/addressed.js';
import { validateHandle } from '../handle.js';
import { relayError } from '../protocol.js';
import { holdFields, isUuid } from './shape.js';

/** @typedef {import('../types.js').HoldEntry} Hold */
/** @typedef {import('../types.js').HoldRow} Row */
/** @typedef {import('../types.js').HoldObservation} Observation */
export const HOLD_LIMITS = Object.freeze({ rows: 32, waits: 4, extensions: 32, log: 16, coverage: 16, refs: 4, string: 256, bytes: 512 * 1024 });
export const LOCAL_ISSUER = Object.freeze(/** @type {const} */ ({ kind: 'local-user' }));

/** @param {unknown} value */
export const holdTime = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** @param {unknown} value */
export const holdText = (value) => typeof value === 'string' && value !== '' && !/\p{Cc}/u.test(value) && Buffer.byteLength(value) <= HOLD_LIMITS.string;
/** @param {unknown} value */
export const isStrongPurpose = (value) => value === 'shared-subsystem' || value === 'save-for-shutdown';
/** @param {unknown} value */
export const isBroadcastPurpose = (value) => value === 'information' || isStrongPurpose(value);
/** @param {unknown} value */
export function holdMember(value) {
  if (!holdFields(value, 'agentId process') || !isDeepStrictEqual(value, validateMember(value)) || Buffer.byteLength(JSON.stringify(value)) > 1536) {
    throw relayError('INVALID_INPUT', 'invalid quiet-host binding');
  }
  return /** @type {import('../types.js').PeerMember} */ (value);
}
/** Whether a check that refuses with INVALID_INPUT accepts its value. Any other error is a fault and stays one.
 * @param {() => unknown} check */
function accepts(check) {
  try { check(); return true; }
  catch (caught) {
    if (/** @type {import('../types.js').Failure} */ (caught).code !== 'INVALID_INPUT') throw caught;
    return false;
  }
}
/** Whether a value is a binding holdMember accepts. @param {unknown} value */
export const validMember = (value) => accepts(() => holdMember(value));
/** @param {unknown} value */
const validHandle = (value) => accepts(() => validateHandle(value)) && isDeepStrictEqual(value, validateHandle(value));
/** @param {unknown} value */
export function holdExemption(value) {
  if (value === null) return null;
  if (!holdFields(value, 'member reason releaser') || !holdText(value.reason) || typeof value.releaser !== 'boolean') {
    throw relayError('INVALID_INPUT', 'invalid quiet-host exemption');
  }
  return { member: holdMember(value.member), reason: value.reason, releaser: value.releaser };
}
/** Whether a value is an exemption holdExemption accepts. @param {unknown} value */
export const validExemption = (value) => accepts(() => holdExemption(value));
/** @param {unknown} value @param {number} count */
export const holdTexts = (value, count) => Array.isArray(value) && value.length <= count && value.every(holdText);
/** @param {unknown} value */
export function validObservation(value) {
  if (!holdFields(value, 'revision configuration refs fenced load stopped ended discharged continued withheld missing root')
    || !holdTime(value.revision) || value.revision < 1 || !holdText(value.configuration) || !holdTexts(value.refs, HOLD_LIMITS.refs)
    || ![true, false, null].includes(value.fenced) || !['drained', 'busy', null].includes(value.load)
    || ![value.stopped, value.ended, value.discharged].every((v) => typeof v === 'boolean')
    || !['prior-work', 'after-prompt', null].includes(value.continued)
    || ![value.withheld, value.missing].every((v) => v === null || holdText(v))
    || (value.continued !== null && (!value.discharged || value.withheld !== null))
    || !(value.root === null || validMember(value.root))) return false;
  const observed = value.fenced !== null || value.load !== null || value.stopped || value.ended
    || value.discharged || value.continued !== null || value.withheld !== null || value.root !== null;
  return observed ? value.refs.length > 0 : value.missing !== null;
}
/** @param {unknown} value */
export function validCoverage(value) {
  return Array.isArray(value) && value.length <= HOLD_LIMITS.coverage
    && new Set(value.map((v) => v?.harness)).size === value.length
    && value.every((v) => holdFields(v, 'harness version mode configuration covered gaps')
      && [v.harness, v.version, v.mode, v.configuration].every(holdText)
      && typeof v.covered === 'boolean' && holdTexts(v.gaps, HOLD_LIMITS.refs));
}

/** @param {unknown} row */
function validRow(row) {
  if (!holdFields(row, 'agentId process source root live receivedAt waits waited observation unavailable woke')
    || !isAddressedAgentId(row.agentId) || !['issuance','entrant'].includes(row.source)
    || !['alive','gone','unknown'].includes(row.live) || !(row.receivedAt === null || holdTime(row.receivedAt))
    || typeof row.waited !== 'boolean' || typeof row.woke !== 'boolean' || typeof row.unavailable !== 'boolean'
    || !Array.isArray(row.waits) || row.waits.length > HOLD_LIMITS.waits
    || new Set(row.waits.map((w) => w?.id)).size !== row.waits.length
    || !(row.observation === null || validObservation(row.observation))) return false;
  if (row.process === null ? row.live !== 'unknown' : !validMember({ agentId: row.agentId, process: row.process })) return false;
  if (!(row.root === null || validMember(row.root))) return false;
  return row.waits.every((w) => holdFields(w, 'id process') && isUuid(w.id)
    && validHandle(w.process) && Buffer.byteLength(JSON.stringify(w)) <= 768);
}
/** @param {unknown} value */
export function validateHold(value) {
  if (!holdFields(value, 'schema id seq updatedAt log kind purpose state issuer host openedAt deadline expiresAt initialExpiry revision close exemption snapshot rows extensions coverage gaps overflow inventoryUnavailable exemptLive deadlineMissed acquiredAt')
    || !isUuid(value.id) || value.purpose !== 'quiet-host' || !isDeepStrictEqual(LOCAL_ISSUER, value.issuer)
    || !holdText(value.host) || !(value.snapshot === null || holdText(value.snapshot))
    || ![value.openedAt, value.deadline, value.initialExpiry, value.expiresAt, value.revision].every(holdTime)
    || value.deadline > value.initialExpiry || value.initialExpiry <= value.openedAt
    || !Array.isArray(value.rows) || value.rows.length > HOLD_LIMITS.rows || !value.rows.every(validRow)
    || !Array.isArray(value.extensions) || value.extensions.length > HOLD_LIMITS.extensions
    || !value.extensions.every((e, i, all) => holdFields(e,'id expiresAt revision') && isUuid(e.id)
      && e.revision === i + 2 && holdTime(e.expiresAt) && e.expiresAt > (all[i - 1]?.expiresAt ?? value.initialExpiry))
    || new Set(value.extensions.map((e) => e.id)).size !== value.extensions.length
    || value.expiresAt !== (value.extensions.at(-1)?.expiresAt ?? value.initialExpiry)
    || !(value.coverage === null || validCoverage(value.coverage)) || !holdTexts(value.gaps, HOLD_LIMITS.refs)
    || !validExemption(value.exemption)
    || (value.exemption === null ? value.exemptLive !== null : !['alive', 'gone', 'unknown'].includes(value.exemptLive))
    || !(value.acquiredAt === null || holdTime(value.acquiredAt))
    || ![value.overflow, value.inventoryUnavailable, value.deadlineMissed].every((v) => typeof v === 'boolean')
    || value.log.length > HOLD_LIMITS.log || Buffer.byteLength(JSON.stringify(value)) > HOLD_LIMITS.bytes) {
    throw relayError('INVALID_ENTRY', 'invalid quiet-host hold');
  }
  const exemption = /** @type {Hold['exemption']} */ (value.exemption);
  const revision = value.extensions.length + 1;
  if (value.state === 'active' && value.close === null && value.revision === revision) return;
  const close = value.close;
  if (value.state === 'closed' && value.revision === revision + 1 && holdFields(close, 'revision at actor reason operationId')
    && close.revision === value.revision && holdTime(close.at) && close.at >= value.openedAt
    && (close.reason === 'expiry' && close.at === value.expiresAt && close.actor === 'service' && close.operationId === null
      || close.reason === 'explicit' && close.at < value.expiresAt && isUuid(close.operationId)
        && (isDeepStrictEqual(close.actor, LOCAL_ISSUER) || (exemption?.releaser && isDeepStrictEqual(close.actor, exemption.member))))) return;
  throw relayError('INVALID_ENTRY', 'invalid quiet-host close or lifecycle revision');
}

/** @param {import('../types.js').HoldStart} start @returns {Hold} */
export function makeHold(start) {
  return { ...start, schema: 1, kind: 'hold', purpose: 'quiet-host', state: 'active', issuer: LOCAL_ISSUER,
    initialExpiry: start.expiresAt, revision: 1, close: null, extensions: [], coverage: null, gaps: [],
    overflow: false, inventoryUnavailable: false, exemptLive: start.exemption ? 'alive' : null, deadlineMissed: false, acquiredAt: null, seq: null, updatedAt: start.openedAt,
    log: [{ seq: null, at: start.openedAt, state: 'active', cause: 'open' }] };
}
/** @param {Hold} entry @param {number} now @param {string} cause @param {Partial<Hold>} patch @returns {Hold} */
export function updateHold(entry, now, cause, patch) {
  const state = patch.state ?? entry.state;
  return { ...entry, ...patch, state, updatedAt: now,
    log: [...entry.log.slice(1 - HOLD_LIMITS.log), { seq: null, at: now, state, cause }] };
}
/** @param {Hold} entry @param {Omit<import('../types.js').HoldClose,'revision'>} close @param {number} now */
export function closeHold(entry, close, now) {
  const revision = entry.revision + 1;
  return updateHold(entry, now, close.reason, { state: 'closed', revision, close: { ...close, revision },
    deadlineMissed: entry.deadlineMissed || (entry.acquiredAt === null && now >= entry.deadline) });
}
/** @param {Hold} entry @param {number} now @returns {import('../types.js').Result<Hold>} */
export function applyHoldClock(entry, now) {
  const changed = entry.state === 'active' && now >= entry.expiresAt;
  return { changed, error: null, entry: changed ? closeHold(entry, {
    at: entry.expiresAt, reason: 'expiry', actor: 'service', operationId: null,
  }, now) : entry };
}
/** @param {Row} row */
export const owesContinuation = (row) => row.waited || row.observation?.stopped === true;
/** @param {Hold} entry */
export function holdTerminal(entry) {
  return entry.state === 'closed' && !entry.overflow && !entry.inventoryUnavailable
    && entry.rows.every((row) => row.live === 'gone'
      || (row.observation?.discharged && (!owesContinuation(row) || row.observation.continued !== null)));
}
