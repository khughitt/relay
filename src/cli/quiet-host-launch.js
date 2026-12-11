// @ts-check
// Launcher-side quiet-host admission (docs/api.md, "relay quiet-host"): typed outcomes in which held
// and unknown are never collapsed, and a Relay that is down never blocks a launcher.
import { setTimeout as delay } from 'node:timers/promises';
import { holdText, holdTime } from '../interaction/hold.js';
import { connectSocket } from '../serve/client.js';

/** @typedef {{id:string, expiresAt:number}[]} Holds */
/** @typedef {{state:'admitted', id:string}|{state:'held', holds:Holds}|{state:'unknown'}|{state:'refused', code:string}
 * |{state:'ended', end:string}|{state:'cancelled', leave:'ended'|'not admitted'|'unknown'}} EnterResult */
/** @typedef {{state:'ended', end:string}|{state:'refused', code:string}|{state:'unknown'}} LeaveResult */

// Ruling R1 on relay-1210c1: long enough for a busy commit chain, short enough that a hung Relay
// does not stall a launcher.
export const REQUEST_MS = 5000;
const RETRY_MS = 1000;
const REFUSED = Object.freeze(['CAPACITY', 'BINDING_UNCONFIRMED', 'ID_CONFLICT', 'INVALID_INPUT']);
const ENDS = Object.freeze(['left', 'launcher gone']);
export const LAUNCH_EXITS = Object.freeze({ admitted: 0, held: 3, unknown: 5, refused: 1, ended: 1, cancelled: 4 });
export const LEAVE_EXITS = Object.freeze({ ended: 0, refused: 1, unknown: 5 });

/** One request on its own connection; any transport failure or timeout is null.
 * @param {string} socketPath @param {'quiet-host.enter'|'quiet-host.leave'} op @param {Record<string, unknown>} fields
 * @returns {Promise<Record<string, any>|null>} */
async function request(socketPath, op, fields) {
  // The signal bounds the connect and the request alike: aborting destroys an open socket, which rejects the request.
  const timeout = AbortSignal.timeout(REQUEST_MS);
  /** @type {Awaited<ReturnType<typeof connectSocket>>|undefined} */
  let conn;
  try {
    conn = await connectSocket(socketPath, { signal: timeout, maxReplyBytes: 1024 * 1024 });
    return /** @type {Record<string, any>} */ (await conn.request(op, fields));
  } catch { return null; }
  finally { conn?.close(); }
}
/** @param {unknown} holds @returns {holds is Holds} */
const validHolds = (holds) => Array.isArray(holds) && holds.length > 0 && holds.every((h) => holdText(h?.id) && holdTime(h?.expiresAt));
/** @param {Record<string, any>|null} reply @param {string} id @returns {EnterResult} */
function enterOutcome(reply, id) {
  if (reply?.ok === false) return REFUSED.includes(reply.error.code) ? { state: 'refused', code: reply.error.code } : { state: 'unknown' };
  if (reply?.ok !== true) return { state: 'unknown' };
  if (reply.outcome === 'admitted' && reply.id === id) return { state: 'admitted', id };
  if (reply.outcome === 'held' && validHolds(reply.holds)) return { state: 'held', holds: reply.holds.map((h) => ({ id: h.id, expiresAt: h.expiresAt })) };
  if (reply.outcome === 'ended' && reply.id === id && ENDS.includes(reply.end)) return { state: 'ended', end: reply.end };
  return { state: 'unknown' };
}

/** @param {string} socketPath @param {string} id @returns {Promise<LeaveResult>} */
export async function leaveLaunch(socketPath, id) {
  const reply = await request(socketPath, 'quiet-host.leave', { id });
  if (reply?.ok === false) return ['NOT_FOUND', 'INVALID_INPUT'].includes(reply.error.code) ? { state: 'refused', code: reply.error.code } : { state: 'unknown' };
  if (reply?.ok === true && reply.id === id && reply.state === 'ended' && ENDS.includes(reply.end)) return { state: 'ended', end: reply.end };
  return { state: 'unknown' };
}

/** Ruling R2 on relay-1210c1: a cancelled enter reports what became of its id, so the launcher
 * retries leave on unknown. An in-flight enter is awaited first: a leave sent beside it could
 * reach the commit chain before it and miss the launch it admits.
 * @param {string} socketPath @param {string} id @param {Promise<Record<string, any>|null>|null} inflight @returns {Promise<EnterResult>} */
async function cancelled(socketPath, id, inflight) {
  if (!inflight) return { state: 'cancelled', leave: 'not admitted' };
  const outcome = enterOutcome(await inflight, id);
  if (outcome.state !== 'admitted' && outcome.state !== 'unknown') return { state: 'cancelled', leave: 'not admitted' };
  const left = await leaveLaunch(socketPath, id);
  return { state: 'cancelled', leave: left.state === 'ended' ? 'ended' : left.state === 'refused' && left.code === 'NOT_FOUND' ? 'not admitted' : 'unknown' };
}

/** @param {string} socketPath @param {{id:string, launcher:import('../types.js').Handle, label:string}} fields
 * @param {number|null} waitMs @param {AbortSignal} stop @returns {Promise<EnterResult>} */
export async function enterLaunch(socketPath, fields, waitMs, stop) {
  const limit = waitMs === null ? null : performance.now() + waitMs;
  const aborted = new Promise((resolve) => stop.addEventListener('abort', () => resolve('cancel'), { once: true }));
  /** @type {Holds|null} */
  let holds = null;
  for (;;) {
    if (stop.aborted) return cancelled(socketPath, fields.id, null);
    const inflight = request(socketPath, 'quiet-host.enter', fields);
    const raced = await Promise.race([inflight, aborted]);
    if (raced === 'cancel') return cancelled(socketPath, fields.id, inflight);
    const outcome = enterOutcome(/** @type {Record<string, any>|null} */ (raced), fields.id);
    if (outcome.state === 'held') holds = outcome.holds;
    else if (outcome.state !== 'unknown') return outcome;
    // An outage before any held answer is unknown at once; after one, the holds told stay in force until they expire.
    const expiry = holds === null ? null : Math.max(...holds.map((h) => h.expiresAt));
    if (expiry === null || (outcome.state === 'unknown' && Date.now() >= expiry)) return { state: 'unknown' };
    const remaining = limit === null ? 0 : limit - performance.now();
    if (remaining <= 0) return { state: 'held', holds: /** @type {Holds} */ (holds) };
    const pause = Math.min(RETRY_MS, remaining, outcome.state === 'unknown' ? Math.max(1, expiry - Date.now()) : RETRY_MS);
    await delay(pause, undefined, { signal: stop }).catch(() => {});
  }
}
