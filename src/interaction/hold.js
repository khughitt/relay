// @ts-check
// Durable hold state and its bounds, shared by the store and service.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAddressedAgentId, validateMember } from '../identity/addressed.js';
import { validateHandle } from '../handle.js';
import { relayError } from '../protocol.js';
import { isUuid } from './message.js';

/** @typedef {import('../types.js').HoldEntry} Hold */
/** @typedef {import('../types.js').AnyHold} AnyHold */
/** @typedef {import('../types.js').BroadcastEntry} Broadcast */
/** @typedef {import('../types.js').BroadcastRow} BroadcastRow */
/** @typedef {import('../types.js').HoldRow} Row */
/** @typedef {import('../types.js').HoldObservation} Observation */
export const HOLD_LIMITS = Object.freeze({ rows: 32, waits: 4, extensions: 32, log: 16, coverage: 16, refs: 4, string: 256, bytes: 512 * 1024 });
export const STRONG_EVIDENCE_AGE_MS = 30_000;
export const STRONG_HOLD_LIMITS = Object.freeze({ rows: 16, rowBytes: 24 * 1024, framingBytes: 128 * 1024, milestoneBytes: 2 * 1024 });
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
/** @param {unknown} value */
export function validStrongCoverage(value) {
  return holdFields(value,'revision observedAt complete refs gaps') && holdTime(value.revision) && value.revision > 0 && holdTime(value.observedAt)
    && typeof value.complete === 'boolean' && Array.isArray(value.refs) && value.refs.length <= 4
    && value.refs.every(holdText) && Array.isArray(value.gaps) && value.gaps.length <= 4 && value.gaps.every(holdText)
    && (value.complete ? value.refs.length > 0 && value.gaps.length === 0 : value.gaps.length > 0);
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
  if (value && typeof value === 'object' && 'purpose' in value && value.purpose !== 'quiet-host') {
    return validateBroadcast(value);
  }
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
/**
 * @overload
 * @param {Hold} entry @param {number} now @returns {import('../types.js').Result<Hold>}
 */
/**
 * @overload
 * @param {Broadcast} entry @param {number} now @returns {import('../types.js').Result<Broadcast>}
 */
/**
 * @overload
 * @param {AnyHold} entry @param {number} now @returns {import('../types.js').Result<AnyHold>}
 */
/** @param {AnyHold} entry @param {number} now @returns {import('../types.js').Result<AnyHold>} */
export function applyHoldClock(entry, now) {
  if (entry.purpose !== 'quiet-host') return clockBroadcast(entry, now);
  const changed = entry.state === 'active' && now >= entry.expiresAt;
  return { changed, error: null, entry: changed ? closeHold(entry, {
    at: entry.expiresAt, reason: 'expiry', actor: 'service', operationId: null,
  }, now) : entry };
}
/** @param {Row} row */
export const owesContinuation = (row) => row.waited || row.observation?.stopped === true;
/** @param {AnyHold} entry */
export function holdTerminal(entry) {
  if (entry.purpose === 'information') return entry.state === 'closed';
  if (entry.purpose !== 'quiet-host') {
    // Strong overflow records only entrants refused at capacity: Relay never bound them, and
    // HQ keeps them at its own fence until it releases the request.
    return entry.state === 'closed' && !entry.inventoryUnavailable
      && entry.rows.every((row) => row.released !== null);
  }
  return entry.state === 'closed' && !entry.overflow && !entry.inventoryUnavailable
    && entry.rows.every((row) => row.live === 'gone'
      || (row.observation?.discharged && (!owesContinuation(row) || row.observation.continued !== null)));
}

const BROADCAST_FIELDS = 'schema id seq updatedAt log kind purpose state issuer host openedAt deadline revision membershipRevision close snapshot rows gaps overflow inventoryUnavailable';
const MILESTONES = /** @type {const} */ (['received', 'decision', 'parked', 'quiescent', 'released', 'observation', 'invalidation']);

/** @param {unknown} value */
export const isStrongPurpose = (value) => value === 'shared-subsystem' || value === 'save-for-shutdown';
/** @param {unknown} value */
export const isBroadcastPurpose = (value) => value === 'information' || isStrongPurpose(value);
/** @param {unknown} value */
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

/** @param {unknown} value */
export function validBroadcastObservation(value) {
  if (!holdFields(value, 'revision configuration observedAt refs park resources handoff fence discharged missing')
    || !holdTime(value.revision) || value.revision < 1 || !holdText(value.configuration) || !holdTime(value.observedAt)
    || !strings(value.refs, HOLD_LIMITS.refs) || !['all', 'empty', null].includes(value.park)
    || ![value.resources, value.handoff, value.discharged].every((flag) => typeof flag === 'boolean')
    || !['entry', 'sustained', 'lost', null].includes(value.fence) || !(value.missing === null || holdText(value.missing))) return false;
  const positive = value.park !== null || value.resources || value.handoff || value.fence === 'entry'
    || value.fence === 'sustained' || value.discharged;
  return (positive ? value.refs.length > 0 : value.missing !== null)
    && (!value.discharged || value.fence === null && value.missing === null);
}

/** @param {unknown} slot @param {typeof MILESTONES[number]} milestone */
function validMilestone(slot, milestone) {
  if (slot === null) return true;
  const verified = milestone !== 'received' && milestone !== 'decision';
  if (!holdFields(slot, 'operationId digest at revision result' + (verified ? ' requestedBy outcome' : ''))
    || !uuid(slot.operationId)
    || typeof slot.digest !== 'string' || !/^[0-9a-f]{64}$/.test(slot.digest)
    || !holdTime(slot.at) || slot.revision !== (milestone === 'released' ? 2 : 1)
      && !(milestone === 'invalidation' && slot.revision === 2)
    || bytes(slot) > STRONG_HOLD_LIMITS.milestoneBytes) return false;
  if (verified && (!['unknown','incomplete','entry-fenced','parked','quiescent','released'].includes(slot.outcome)
    || !(isDeepStrictEqual(slot.requestedBy, LOCAL_ISSUER) || holdMember(slot.requestedBy)))) return false;
  const { result } = slot;
  switch (milestone) {
    case 'received': return holdFields(result, 'received') && result.received === true;
    case 'decision':
      return holdFields(result, 'accepted reason') && (result.accepted === true ? result.reason === null
        : result.accepted === false && holdText(result.reason));
    case 'invalidation':
      return holdFields(result, 'reason observation') && holdText(result.reason)
        && (result.observation === null || validBroadcastObservation(result.observation));
    default:
      if (!validBroadcastObservation(result)) return false;
      if (milestone === 'parked') return result.park !== null && !result.discharged;
      if (milestone === 'quiescent') return slot.outcome === 'quiescent' && result.park !== null && result.resources && result.fence === 'sustained'
        && result.missing === null && !result.discharged;
      return result.discharged === (milestone === 'released') && (milestone !== 'released' || slot.outcome === 'released' && result.missing === null);
  }
}

/** @param {unknown} row @param {Broadcast} entry */
function validBroadcastRow(row, entry) {
  if (!holdFields(row, 'agentId process source route attemptedAt ' + MILESTONES.join(' '))
    || !isAddressedAgentId(row.agentId) || !['issuance', 'entrant'].includes(row.source)
    || !(row.route === null || holdText(row.route))
    || !(row.attemptedAt === null || holdTime(row.attemptedAt) && row.attemptedAt >= entry.openedAt && row.attemptedAt < entry.deadline)
    || (row.process !== null && !holdMember({ agentId: row.agentId, process: row.process }))
    || !MILESTONES.every((key) => validMilestone(row[key], key))
    || bytes(row) > STRONG_HOLD_LIMITS.rowBytes) return false;
  const stamps = MILESTONES.map((key) => row[key]).filter((slot) => slot !== null);
  if (stamps.some((slot) => slot.at < entry.openedAt || slot.at > entry.updatedAt
    || slot.revision > entry.revision || entry.close && slot.revision === 1 && slot.at > entry.close.at)) return false;
  if (stamps.some((slot, index) => stamps.slice(0,index).some((other) => other.operationId === slot.operationId
    && !(other.digest === slot.digest && other.at === slot.at && other.revision === slot.revision
      && isDeepStrictEqual(other.requestedBy,slot.requestedBy) && slot.requestedBy !== undefined)))) return false;
  if (row.process === null && stamps.length > 0) return false;
  if (row.received && row.received.at >= entry.deadline) return false;
  if (entry.purpose === 'information') return row.source === 'issuance' && stamps.length === Number(row.received !== null);
  if (row.decision && (!row.received || row.decision.at < row.received.at || row.decision.at >= entry.deadline)) return false;
  if (row.parked && (!row.decision?.result.accepted || row.parked.at < row.decision.at || row.parked.at >= entry.deadline)) return false;
  if (row.quiescent && (!row.parked || row.quiescent.at < row.parked.at || row.quiescent.at >= entry.deadline
    || entry.purpose === 'save-for-shutdown' && !row.quiescent.result.handoff)) return false;
  if (row.released && (!entry.close || row.released.at < entry.close.at || row.released.result.observedAt < entry.close.at)) return false;
  return [row.parked,row.quiescent,row.observation,row.released].every((slot) => !slot
    || slot.result.configuration === entry.configuration && slot.result.observedAt <= slot.at);
}

/** @param {unknown} value */
function validateBroadcast(value) {
  const info = value && typeof value === 'object' && 'purpose' in value && value.purpose === 'information';
  if (!holdFields(value, BROADCAST_FIELDS + (info ? ' text' : ' scope configuration exemption acquisitionEnded acquiredAt'))
    || !isBroadcastPurpose(value.purpose) || !uuid(value.id) || !holdText(value.host)
    || !(isDeepStrictEqual(value.issuer, LOCAL_ISSUER) || holdMember(value.issuer))
    || ![value.openedAt, value.deadline, value.membershipRevision].every(holdTime) || value.membershipRevision < 1
    || value.deadline <= value.openedAt || value.updatedAt < value.openedAt
    || !(value.snapshot === null || holdText(value.snapshot)) || !strings(value.gaps, HOLD_LIMITS.refs)
    || ![value.overflow, value.inventoryUnavailable].every((flag) => typeof flag === 'boolean')
    || !Array.isArray(value.rows) || value.rows.length > (info ? HOLD_LIMITS.rows : STRONG_HOLD_LIMITS.rows)
    || !Array.isArray(value.log) || value.log.length > HOLD_LIMITS.log
    || !value.log.every((row) => holdText(row.cause))
    || (info ? !holdText(value.text) || value.membershipRevision !== 1
      : !holdText(value.scope) || !holdText(value.configuration) || typeof value.acquisitionEnded !== 'boolean' || value.acquisitionEnded && value.updatedAt < value.deadline
        || value.purpose === 'save-for-shutdown' && value.exemption !== null
        || !(value.acquiredAt === null || holdTime(value.acquiredAt) && value.acquiredAt >= value.openedAt && value.acquiredAt < value.deadline))) {
    throw relayError('INVALID_ENTRY', 'invalid broadcast hold');
  }
  const entry = /** @type {Broadcast} */ (/** @type {unknown} */ (value));
  if (entry.purpose !== 'information') holdExemption(entry.exemption);
  const length = bytes(entry);
  if (length > HOLD_LIMITS.bytes
    || (!info && length - entry.rows.reduce((sum, row) => sum + bytes(row), 0) > STRONG_HOLD_LIMITS.framingBytes)
    || !entry.rows.every((row, i, rows) => validBroadcastRow(row, entry)
      && !rows.slice(0, i).some((other) => other.agentId === row.agentId && isDeepStrictEqual(other.process, row.process)))) {
    throw relayError('INVALID_ENTRY', 'invalid or oversized broadcast rows');
  }
  const close = entry.close;
  if (entry.state === 'active' && close === null && entry.revision === 1) return;
  if (entry.state === 'closed' && entry.revision === 2 && holdFields(close, 'revision at actor reason operationId')
    && close.revision === 2 && holdTime(close.at) && close.at >= entry.openedAt && close.at <= entry.updatedAt) {
    if (close.reason === (info ? 'withdrawn' : 'explicit') && uuid(close.operationId)
      && (isDeepStrictEqual(close.actor, entry.issuer) || isDeepStrictEqual(close.actor, LOCAL_ISSUER))) return;
    if (info && close.actor === 'service' && close.operationId === null
      && (close.reason === 'expiry' && close.at === entry.deadline
        || close.reason === 'empty' && entry.rows.length === 0
        || close.reason === 'received' && entry.rows.length > 0 && entry.rows.every((row) => row.received))) return;
  }
  throw relayError('INVALID_ENTRY', 'invalid broadcast close or lifecycle revision');
}

/** @param {Broadcast} entry @param {number} now @param {string} cause @param {Partial<Broadcast>} patch @returns {Broadcast} */
export function updateBroadcast(entry, now, cause, patch) {
  const state = patch.state ?? entry.state;
  return /** @type {Broadcast} */ ({ ...entry, ...patch, state, updatedAt: now,
    log: [...entry.log.slice(1 - HOLD_LIMITS.log), { seq: null, at: now, state, cause }] });
}

/** @param {Broadcast} entry @param {Omit<import('../types.js').BroadcastClose,'revision'>} close @param {number} now */
function sealBroadcast(entry, close, now) {
  return updateBroadcast(entry, now, close.reason, { state: 'closed', revision: 2, close: { ...close, revision: 2 } });
}

/** @param {Broadcast} entry @param {number} now @returns {import('../types.js').Result<Broadcast>} */
function clockBroadcast(entry, now) {
  let next = entry;
  if (entry.state === 'active') {
    if (entry.purpose === 'information') {
      const reason = entry.rows.length === 0 ? 'empty' : now >= entry.deadline ? 'expiry'
        : entry.rows.every((row) => row.received) ? 'received' : null;
      if (reason) next = sealBroadcast(entry, {
        at: reason === 'expiry' ? entry.deadline : now, actor: 'service', reason, operationId: null,
      }, now);
    } else if (!entry.acquisitionEnded && now >= entry.deadline) {
      next = updateBroadcast(entry, now, 'acquisition-deadline', { acquisitionEnded: true });
    }
  }
  return { changed: next !== entry, error: null, entry: next };
}

/** @param {unknown} value */
export const broadcastDigest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** @param {Broadcast} entry @param {import('../types.js').PeerMember} member */
export const broadcastRowIndex = (entry, member) => entry.rows.findIndex((row) => row.agentId === member.agentId && isDeepStrictEqual(row.process, member.process));

/** @param {Broadcast} entry @param {number} revision @param {number} now */
export function requireBroadcastAcquisition(entry, revision, now) {
  if (entry.state !== 'active') throw relayError('CLOSED_HOLD', 'broadcast has closed');
  if (entry.revision !== revision) throw relayError('STALE_HOLD', 'broadcast lifecycle revision changed');
  if (now >= entry.deadline) throw relayError('ACQUISITION_EXPIRED', 'broadcast acquisition deadline passed');
}

/** @param {Broadcast} entry @param {import('../types.js').PeerMember} member @param {number} revision @param {string} operationId @param {number} now */
export function receiveBroadcast(entry, member, revision, operationId, now) {
  if (!uuid(operationId)) throw relayError('INVALID_INPUT', 'invalid operation UUID');
  const index = broadcastRowIndex(entry, member);
  if (index < 0) throw relayError('FORBIDDEN', 'not a broadcast recipient');
  const row = entry.rows[index];
  const digest = broadcastDigest(['received', entry.id, member.agentId, revision, operationId]);
  if (row.received?.operationId === operationId && row.received.digest === digest) {
    return { entry, changed: false, error: null, result: row.received.result };
  }
  requireBroadcastAcquisition(entry, revision, now);
  if (row.received) throw relayError('HOLD_CONFLICT', 'receipt already recorded');
  const result = /** @type {const} */ ({ received: true });
  const rows = entry.rows.with(index, { ...row, received: { result, operationId, digest, at: now, revision } });
  const next = updateBroadcast(entry, now, 'received', { rows });
  return { entry: clockBroadcast(next, now).entry, changed: true, error: null, result };
}

/** @param {Broadcast} entry @param {import('../types.js').AddressedActor} actor @param {number} revision @param {string} operationId @param {number} now */
export function closeBroadcast(entry, actor, revision, operationId, now) {
  if (!uuid(operationId)) throw relayError('INVALID_INPUT', 'invalid operation UUID');
  if (!isDeepStrictEqual(actor, LOCAL_ISSUER) && !isDeepStrictEqual(actor, entry.issuer)) throw relayError('FORBIDDEN', 'only the issuer or local recovery can close a broadcast');
  const current = clockBroadcast(entry, now).entry;
  if (current.close?.operationId === operationId && current.close.revision === revision + 1
      && isDeepStrictEqual(current.close.actor, actor)) return { entry: current, changed: current !== entry, error: null };
  if (current.state !== 'active') throw relayError('CLOSED_HOLD', 'broadcast has closed');
  if (current.revision !== revision) throw relayError('STALE_HOLD', 'broadcast lifecycle revision changed');
  return { entry: sealBroadcast(current, { at: now, actor, operationId,
    reason: current.purpose === 'information' ? 'withdrawn' : 'explicit' }, now), changed: true, error: null };
}
