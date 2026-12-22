// @ts-check
// Durable state of the broadcast purposes: an information notice and the two strong writer holds. The quiet-host hold
// and the primitives shared with it are hold.js.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAddressedAgentId } from '../identity/addressed.js';
import { relayError } from '../protocol.js';
import { HOLD_LIMITS, LOCAL_ISSUER, holdText, holdTexts, holdTime, isBroadcastPurpose, validExemption, validMember } from './hold.js';
import { holdFields, isUuid } from './shape.js';

/** @typedef {import('../types.js').BroadcastEntry} Broadcast */

export const STRONG_EVIDENCE_AGE_MS = 30_000;
export const STRONG_HOLD_LIMITS = Object.freeze({ rows: 16, rowBytes: 24 * 1024, framingBytes: 128 * 1024, milestoneBytes: 2 * 1024 });

/** @param {unknown} value */
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

/** @param {unknown} value */
export function validStrongCoverage(value) {
  return holdFields(value,'revision observedAt complete refs gaps') && holdTime(value.revision) && value.revision > 0 && holdTime(value.observedAt)
    && typeof value.complete === 'boolean' && Array.isArray(value.refs) && value.refs.length <= 4
    && value.refs.every(holdText) && Array.isArray(value.gaps) && value.gaps.length <= 4 && value.gaps.every(holdText)
    && (value.complete ? value.refs.length > 0 && value.gaps.length === 0 : value.gaps.length > 0);
}

const BROADCAST_FIELDS = 'schema id seq updatedAt log kind purpose state issuer host openedAt deadline revision membershipRevision close snapshot rows gaps overflow inventoryUnavailable';
const MILESTONES = /** @type {const} */ (['received', 'decision', 'parked', 'quiescent', 'released', 'observation', 'invalidation']);

/** @param {unknown} value */
export function validBroadcastObservation(value) {
  if (!holdFields(value, 'revision configuration observedAt refs park resources handoff fence discharged missing')
    || !holdTime(value.revision) || value.revision < 1 || !holdText(value.configuration) || !holdTime(value.observedAt)
    || !holdTexts(value.refs, HOLD_LIMITS.refs) || !['all', 'empty', null].includes(value.park)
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
    || !isUuid(slot.operationId)
    || typeof slot.digest !== 'string' || !/^[0-9a-f]{64}$/.test(slot.digest)
    || !holdTime(slot.at) || slot.revision !== (milestone === 'released' ? 2 : 1)
      && !(milestone === 'invalidation' && slot.revision === 2)
    || bytes(slot) > STRONG_HOLD_LIMITS.milestoneBytes) return false;
  if (verified && (!['unknown','incomplete','entry-fenced','parked','quiescent','released'].includes(slot.outcome)
    || !(isDeepStrictEqual(slot.requestedBy, LOCAL_ISSUER) || validMember(slot.requestedBy)))) return false;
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
    || (row.process !== null && !validMember({ agentId: row.agentId, process: row.process }))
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
export function validateBroadcast(value) {
  const info = value && typeof value === 'object' && 'purpose' in value && value.purpose === 'information';
  if (!holdFields(value, BROADCAST_FIELDS + (info ? ' text' : ' scope configuration exemption acquisitionEnded acquiredAt'))
    || !isBroadcastPurpose(value.purpose) || !isUuid(value.id) || !holdText(value.host)
    || !(isDeepStrictEqual(value.issuer, LOCAL_ISSUER) || validMember(value.issuer))
    || ![value.openedAt, value.deadline, value.membershipRevision].every(holdTime) || value.membershipRevision < 1
    || value.deadline <= value.openedAt || value.updatedAt < value.openedAt
    || !(value.snapshot === null || holdText(value.snapshot)) || !holdTexts(value.gaps, HOLD_LIMITS.refs)
    || ![value.overflow, value.inventoryUnavailable].every((flag) => typeof flag === 'boolean')
    || !Array.isArray(value.rows) || value.rows.length > (info ? HOLD_LIMITS.rows : STRONG_HOLD_LIMITS.rows)
    || !Array.isArray(value.log) || value.log.length > HOLD_LIMITS.log
    || !value.log.every((row) => holdText(row.cause))
    || (info ? !holdText(value.text) || value.membershipRevision !== 1
      : !holdText(value.scope) || !holdText(value.configuration) || typeof value.acquisitionEnded !== 'boolean' || value.acquisitionEnded && value.updatedAt < value.deadline
        || !validExemption(value.exemption) || value.purpose === 'save-for-shutdown' && value.exemption !== null
        || !(value.acquiredAt === null || holdTime(value.acquiredAt) && value.acquiredAt >= value.openedAt && value.acquiredAt < value.deadline))) {
    throw relayError('INVALID_ENTRY', 'invalid broadcast hold');
  }
  const entry = /** @type {Broadcast} */ (/** @type {unknown} */ (value));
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
    if (close.reason === (info ? 'withdrawn' : 'explicit') && isUuid(close.operationId)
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
export function clockBroadcast(entry, now) {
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

/** @param {Broadcast} entry */
export function broadcastTerminal(entry) {
  if (entry.purpose === 'information') return entry.state === 'closed';
  // Strong overflow records only entrants refused at capacity: Relay never bound them, and
  // HQ keeps them at its own fence until it releases the request.
  return entry.state === 'closed' && !entry.inventoryUnavailable
    && entry.rows.every((row) => row.released !== null);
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
  if (!isUuid(operationId)) throw relayError('INVALID_INPUT', 'invalid operation UUID');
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
  if (!isUuid(operationId)) throw relayError('INVALID_INPUT', 'invalid operation UUID');
  if (!isDeepStrictEqual(actor, LOCAL_ISSUER) && !isDeepStrictEqual(actor, entry.issuer)) throw relayError('FORBIDDEN', 'only the issuer or local recovery can close a broadcast');
  const current = clockBroadcast(entry, now).entry;
  if (current.close?.operationId === operationId && current.close.revision === revision + 1
      && isDeepStrictEqual(current.close.actor, actor)) return { entry: current, changed: current !== entry, error: null };
  if (current.state !== 'active') throw relayError('CLOSED_HOLD', 'broadcast has closed');
  if (current.revision !== revision) throw relayError('STALE_HOLD', 'broadcast lifecycle revision changed');
  return { entry: sealBroadcast(current, { at: now, actor, operationId,
    reason: current.purpose === 'information' ? 'withdrawn' : 'explicit' }, now), changed: true, error: null };
}
