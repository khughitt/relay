// @ts-check
// Reduce trusted HQ observations without erasing one-shot milestones.
import { isDeepStrictEqual } from 'node:util';
import { broadcastDigest, STRONG_EVIDENCE_AGE_MS,
  STRONG_HOLD_LIMITS, validBroadcastObservation } from '../../interaction/hold.js';
import { holdFields } from '../../interaction/shape.js';
import { relayError } from '../../protocol.js';

/** @typedef {import('../../types.js').StrongHoldEntry} Hold */
/** @typedef {import('../../types.js').BroadcastRow} Row */
/** @typedef {import('../../types.js').AddressedActor} Actor */
/** @typedef {import('../../types.js').BroadcastOutcome} Outcome */
/** @typedef {import('../../types.js').BroadcastObservation} Observation */
/** @typedef {NonNullable<Row['observation']>} Slot */
/** @typedef {import('../quiet-host/verifier.js').Request} Frame */

/** @param {number} at @param {number} now */
export const fresh = (at, now) => at <= now && now - at <= STRONG_EVIDENCE_AGE_MS;

/** @param {Row} row @param {Actor} actor @param {string} operationId @param {number} revision */
export function replayCheck(row, actor, operationId, revision) {
  if (row.received?.operationId === operationId || row.decision?.operationId === operationId) {
    throw relayError('ID_CONFLICT','operation ID already names a recipient action');
  }
  const slot = [row.released,row.quiescent,row.parked,row.observation,row.invalidation].find(slot => slot?.operationId === operationId);
  if (!slot) return null;
  if (slot.revision !== revision || !isDeepStrictEqual(slot.requestedBy,actor)) {
    throw relayError('ID_CONFLICT','operation ID already names a different verification');
  }
  const result = slot.result;
  return { outcome:slot.outcome, observation:'reason' in result ? result.observation : result };
}

/** @param {object} slot */
const fits = (slot) => Buffer.byteLength(JSON.stringify(slot)) <= STRONG_HOLD_LIMITS.milestoneBytes;

/** @param {{hold:Hold,row:Row,previous:Row,actor:Actor,operationId:string,now:number,request:Frame,reply:Record<string,any>|null}} input */
export function applyObservation({hold,row,previous,actor,operationId,now,request,reply}) {
  const base = { operationId, at:now, revision:hold.revision, requestedBy:actor };
  const value = reply && holdFields(reply,'request observation') && isDeepStrictEqual(reply.request,request)
    && validBroadcastObservation(reply.observation) ? /** @type {Observation} */ (reply.observation) : null;
  const last = hold.close ? row.released : row.observation;
  /** @param {string} reason */
  function unknown(reason) {
    if (row !== previous) return { row, outcome:'stale', observation:null };
    const invalidation = /** @type {NonNullable<Row['invalidation']>} */ ({ ...base, outcome:'unknown',
      digest:broadcastDigest([request,reason]), result:{reason,observation:null} });
    return { row:{...row,invalidation}, outcome:'unknown', observation:null };
  }
  if (!value || value.configuration !== hold.configuration || !fresh(value.observedAt,now)
    || value.observedAt < (hold.close?.at ?? hold.openedAt) || value.discharged !== Boolean(hold.close)) {
    return unknown('HQ evidence is missing, stale or does not match this hold');
  }
  const invalidated = row.invalidation;
  if (!hold.close && invalidated && (value.observedAt < invalidated.at
    || invalidated !== previous.invalidation && value.observedAt === invalidated.at)) {
    return { row, outcome:'stale', observation:null };
  }
  const digest = broadcastDigest({request,observation:value});
  if (last && value.revision < last.result.revision) return { row, outcome:'stale', observation:null };
  if (last && value.revision === last.result.revision) {
    if (digest !== last.digest) throw relayError('HOLD_CONFLICT','HQ evidence revision has different content');
    if (row.invalidation && row.invalidation.at >= last.at && row.invalidation.result.observation === null) {
      return { row, outcome:'stale', observation:null };
    }
    return { row, outcome:last.outcome, observation:last.result };
  }
  if (last && value.observedAt < last.result.observedAt) return {row,outcome:'stale',observation:null};
  if (hold.close) {
    if (row.released) return { row, outcome:'released', observation:row.released.result };
    const released = /** @type {Slot} */ ({...base,digest,result:value,outcome:'released'});
    return fits(released) ? { row:{...row,released}, outcome:'released', observation:value } : unknown('HQ release evidence exceeds the slot limit');
  }

  const accepted = row.decision?.result.accepted && value.observedAt >= row.decision.at;
  const verifiedPark = accepted && value.park !== null;
  const held = verifiedPark && value.missing === null && value.fence === 'sustained' && value.resources
    && (hold.purpose !== 'save-for-shutdown' || value.handoff);
  const mayAcquire = !hold.acquisitionEnded && now < hold.deadline;
  const mayRefresh = hold.acquiredAt !== null && row.quiescent !== null
    && last?.outcome === 'quiescent'
    && (!row.invalidation || row.invalidation.at < last.at);
  if (!mayAcquire && !mayRefresh) return {row,outcome:'acquisition-expired',observation:null};
  /** @type {Outcome} */
  const outcome = held ? 'quiescent' : verifiedPark ? 'parked' : value.fence === 'entry' ? 'entry-fenced' : 'incomplete';
  const observation = { ...base, digest, result:value, outcome };
  if (!fits(observation)) return unknown('HQ observation exceeds the slot limit');
  let invalidation = row.invalidation;
  if (row.quiescent && !held) {
    const result = {reason:value.missing ?? 'current HQ hold evidence was lost',observation:value};
    invalidation = {...base,digest,result,outcome};
    if (!fits(invalidation)) invalidation = {...invalidation,result:{...result,observation:null}};
  }
  const next = { ...row, observation, invalidation,
    parked:row.parked ?? (mayAcquire && verifiedPark ? observation : null),
    quiescent:row.quiescent ?? (mayAcquire && held ? observation : null) };
  return {row:next, outcome, observation:value};
}
