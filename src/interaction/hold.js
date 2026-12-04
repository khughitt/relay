// @ts-check
// Durable quiet-host state and its bounds, shared by the store and service.
import { isDeepStrictEqual } from 'node:util';
import { isAddressedAgentId, validateMember } from '../identity/addressed.js';
import { validateHandle } from '../handle.js';
import { relayError } from '../protocol.js';
import { isUuid } from './message.js';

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
const uuid = (value) => typeof value === 'string' && isUuid(value);
/** @param {unknown} value @param {string} fields @returns {value is Record<string, any>} */
export function holdFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const expected = fields.split(' ');
  return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}
/** @param {unknown} value */
export function holdMember(value) {
  if (!holdFields(value, 'agentId process') || !isDeepStrictEqual(value, validateMember(value)) || Buffer.byteLength(JSON.stringify(value)) > 1536) {
    throw relayError('INVALID_INPUT', 'invalid quiet-host binding');
  }
  return /** @type {import('../types.js').PeerMember} */ (value);
}
/** @param {unknown} value */
export function holdExemption(value) {
  if (value === null) return null;
  if (!holdFields(value, 'member reason releaser') || !holdText(value.reason) || typeof value.releaser !== 'boolean') {
    throw relayError('INVALID_INPUT', 'invalid quiet-host exemption');
  }
  return { member: holdMember(value.member), reason: value.reason, releaser: value.releaser };
}
/** @param {unknown} value @param {number} count */
const strings = (value, count) => Array.isArray(value) && value.length <= count && value.every(holdText);
/** @param {unknown} value */
export function validObservation(value) {
  if (!holdFields(value, 'revision configuration refs fenced load stopped ended discharged continued withheld missing root')
    || !holdTime(value.revision) || value.revision < 1 || !holdText(value.configuration) || !strings(value.refs, HOLD_LIMITS.refs)
    || ![true, false, null].includes(value.fenced) || !['drained', 'busy', null].includes(value.load)
    || ![value.stopped, value.ended, value.discharged].every((v) => typeof v === 'boolean')
    || !['prior-work', 'after-prompt', null].includes(value.continued)
    || ![value.withheld, value.missing].every((v) => v === null || holdText(v))
    || (value.continued !== null && (!value.discharged || value.withheld !== null))) return false;
  if (value.root !== null) holdMember(value.root);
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
      && typeof v.covered === 'boolean' && strings(v.gaps, HOLD_LIMITS.refs));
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
  if (row.process === null ? row.live !== 'unknown' : !holdMember({ agentId: row.agentId, process: row.process })) return false;
  if (row.root !== null) holdMember(row.root);
  return row.waits.every((w) => holdFields(w, 'id process') && uuid(w.id)
    && isDeepStrictEqual(w.process, validateHandle(w.process)) && Buffer.byteLength(JSON.stringify(w)) <= 768);
}
/** @param {unknown} value */
export function validateHold(value) {
  if (!holdFields(value, 'schema id seq updatedAt log kind purpose state issuer host openedAt deadline expiresAt initialExpiry revision close exemption snapshot rows extensions coverage gaps overflow inventoryUnavailable exemptLive deadlineMissed acquiredAt')
    || !uuid(value.id) || value.purpose !== 'quiet-host' || !isDeepStrictEqual(LOCAL_ISSUER, value.issuer)
    || !holdText(value.host) || !(value.snapshot === null || holdText(value.snapshot))
    || ![value.openedAt, value.deadline, value.initialExpiry, value.expiresAt, value.revision].every(holdTime)
    || value.deadline > value.initialExpiry || value.initialExpiry <= value.openedAt
    || !Array.isArray(value.rows) || value.rows.length > HOLD_LIMITS.rows || !value.rows.every(validRow)
    || !Array.isArray(value.extensions) || value.extensions.length > HOLD_LIMITS.extensions
    || !value.extensions.every((e, i, all) => holdFields(e,'id expiresAt revision') && uuid(e.id)
      && e.revision === i + 2 && holdTime(e.expiresAt) && e.expiresAt > (all[i - 1]?.expiresAt ?? value.initialExpiry))
    || new Set(value.extensions.map((e) => e.id)).size !== value.extensions.length
    || value.expiresAt !== (value.extensions.at(-1)?.expiresAt ?? value.initialExpiry)
    || !(value.coverage === null || validCoverage(value.coverage)) || !strings(value.gaps, HOLD_LIMITS.refs)
    || (value.exemption === null ? value.exemptLive !== null : !['alive', 'gone', 'unknown'].includes(value.exemptLive))
    || !(value.acquiredAt === null || holdTime(value.acquiredAt))
    || ![value.overflow, value.inventoryUnavailable, value.deadlineMissed].every((v) => typeof v === 'boolean')
    || value.log.length > HOLD_LIMITS.log || Buffer.byteLength(JSON.stringify(value)) > HOLD_LIMITS.bytes) {
    throw relayError('INVALID_ENTRY', 'invalid quiet-host hold');
  }
  const exemption = holdExemption(value.exemption);
  const revision = value.extensions.length + 1;
  if (value.state === 'active' && value.close === null && value.revision === revision) return;
  const close = value.close;
  if (value.state === 'closed' && value.revision === revision + 1 && holdFields(close, 'revision at actor reason operationId')
    && close.revision === value.revision && holdTime(close.at) && close.at >= value.openedAt
    && (close.reason === 'expiry' && close.at === value.expiresAt && close.actor === 'service' && close.operationId === null
      || close.reason === 'explicit' && close.at < value.expiresAt && uuid(close.operationId)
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
