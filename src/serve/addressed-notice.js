// @ts-check
// Service operations for addressed notices (records relay/docs/specs/addressed-session-notices.md, "One notice, one
// recipient"): admission behind both addressed gates, replay by the still-bound sender, recipient reads and receipt,
// and sender or local-recovery status and withdrawal. Callers reach these through ./addressed.js, which routes by kind.
import { isDeepStrictEqual } from 'node:util';
import { relayError } from '../protocol.js';
import { monotonicMs } from '../identity/addressed.js';
import { noticeRoute, routeDisposition, routeName } from '../delivery/index.js';
import { checkAddressedNotice, validateMessage } from '../interaction/message.js';
import * as N from '../interaction/addressed-notice.js';
import * as L from '../interaction/lifecycle.js';

/** @typedef {import('../types.js').PeerMember} Member */
/** @typedef {import('../types.js').AddressedActor} Actor */
/** @typedef {import('../types.js').AddressedNoticeEntry} NoticeEntry */
/** @typedef {import('../types.js').Entry} Entry */
/** @typedef {'sender'|'recipient'} Role */
/** @typedef {(entry: any, now: number) => import('../types.js').Result} Mutate */
/** @typedef {{is:(entry:Entry|null)=>boolean, party:(entry:any, role:Role)=>Member, view:(entry:any, states:string[])=>object}} BoundKind */
/** @typedef {(kind:BoundKind, actor:Actor, id:string, role:Role, mutate?:Mutate)=>Promise<any>} BoundOn */

/** The Stop CLI reads at most this many reply bytes, newline included. */
export const REPLY_BYTES = 8192;
/** Whether an attempt reply fits the Stop CLI's read bound, counting the client's reqId at its widest.
 * @param {Record<string, unknown>} reply */
export function withinReply(reply) {
  return Buffer.byteLength(JSON.stringify({ reqId: Number.MAX_SAFE_INTEGER, ok: true, ...reply })) + 1 <= REPLY_BYTES;
}
/** Each boundary spends its own slot. */
const SLOTS = Object.freeze({ 'turn-end': /** @type {const} */ ('fallback'), 'mid-turn': /** @type {const} */ ('push') });
/** @param {unknown} value @returns {'turn-end'|'mid-turn'} */
export function checkNoticeSelector(value) {
  const boundary = /** @type {{boundary?: unknown}} */ (value)?.boundary;
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1
    || (boundary !== 'turn-end' && boundary !== 'mid-turn')) {
    throw relayError('INVALID_INPUT', 'notices must be {boundary: "turn-end"|"mid-turn"}');
  }
  return boundary;
}

/** @param {NoticeEntry} entry */
function routeEvidence(entry) {
  // Route evidence comes from the recipient harness's route table rows alone: a spent slot, a reply or silence is
  // never display, and no row is ready without installation identity (R6).
  const harness = entry.route.recipient.agentId.slice(0, entry.route.recipient.agentId.indexOf(':'));
  return { ...routeDisposition(harness), manualCoordination: entry.state === 'pending' && entry.route.receivedAt === null };
}
/** @param {NoticeEntry} entry @param {string[]} states */
function statusView(entry, [sender, recipient]) {
  return { entry, routeEvidence: routeEvidence(entry), bindings: {
    sender: sender === 'gone' || sender === 'replaced' ? `sender ${sender}` : sender, recipient,
  } };
}
/** @type {BoundKind} */
const NOTICE = { is: N.isAddressedNotice, party: (entry, role) => entry.route[role], view: statusView };

/** @param {{
 * store: Awaited<ReturnType<typeof import('../interaction/store.js').loadStore>>['store'],
 * probed:<P,T>(probe:()=>Promise<P>,apply:(proof:P,now:number,fresh:boolean)=>T|Promise<T>)=>Promise<T>,
 * commit:(r:import('../types.js').Result)=>Promise<{entry:Entry,error:import('../types.js').Refusal|null}>,
 * bindings:import('./binding/index.js').ProbeBindings, requireAlive:(status:string)=>void, boundOn:BoundOn,
 * withBindings:<T>(members:Member[], apply:(states:string[], now:number)=>T|Promise<T>, deadline?:number)=>Promise<T>
 * }} core
 * @param {{admission:boolean}} options admission is true only when both addressed and notice admission are on */
export function createAddressedNotices({ store, probed, commit, bindings, requireAlive, boundOn, withBindings }, { admission }) {
  /** @param {Actor} actor @param {string} id @param {Role} role @param {Mutate} [mutate] */
  const on = (actor, id, role, mutate) => boundOn(NOTICE, actor, id, role, mutate);
  /** @param {Member} sender @param {NoticeEntry} saved @param {import('../types.js').NoticeMessage} notice @param {string[]} states @param {number} now */
  async function replay(sender, saved, notice, states, now) {
    // Only the stored sender binding and content decide a replay: the recipient may have exited or been replaced, and
    // the notice is never retargeted.
    if (!isDeepStrictEqual(saved.route.sender, sender) || !isDeepStrictEqual(saved.notice, notice)) return { entry: null, error: { code: 'ID_CONFLICT' } };
    requireAlive(states[0]);
    const { entry } = await commit(L.applyClock(saved, now));
    return { ...statusView(/** @type {NoticeEntry} */ (entry), states), error: null };
  }
  /** @param {Member} sender @param {Member|null} recipient @param {import('../types.js').NoticeMessage} message @param {string[]} states @param {number} now */
  async function admit(sender, recipient, message, states, now) {
    if (!admission) throw relayError('ADMISSION_DISABLED', 'addressed notice admission is disabled');
    if (recipient === null) throw relayError('BINDING_UNCONFIRMED', 'a new notice needs the exact recipient binding');
    const notice = checkAddressedNotice(message, sender.agentId, recipient.agentId);
    if (notice.createdAt > now + 1000) throw relayError('INVALID_MESSAGE', 'notice createdAt is more than one second ahead');
    if (notice.body.expiresAt <= now) throw relayError('INVALID_MESSAGE', 'notice expiresAt must be in the future');
    requireAlive(states[0]);
    requireAlive(states[1]);
    const { entry } = await commit({ entry: N.createAddressedNotice(notice, sender, recipient, now), changed: true, error: null });
    return { ...statusView(/** @type {NoticeEntry} */ (entry), states), error: null };
  }
  return {
    /** @param {Member} sender @param {Member|null} recipient @param {import('../types.js').NoticeMessage} message */
    async submit(sender, recipient, message) {
      const notice = validateMessage(message);
      if (notice.kind !== 'notice') throw relayError('INVALID_MESSAGE', 'expected a notice message');
      for (;;) {
        const result = await probed(async () => {
          const saved = store.get(notice.id);
          if (!saved && !admission) throw relayError('ADMISSION_DISABLED', 'addressed notice admission is disabled');
          const members = !saved ? (recipient ? [sender, recipient] : [sender])
            : N.isAddressedNotice(saved) ? [saved.route.sender, saved.route.recipient] : [];
          return { saved, states: members.length ? await bindings(members) : [] };
        }, async (proof, now, fresh) => {
          const saved = store.get(notice.id);
          if (saved !== proof.saved) return null; // changed during lookup: decide again on fresh evidence
          const states = fresh ? proof.states : proof.states.map(() => 'unknown');
          if (!saved) return admit(sender, recipient, notice, states, now);
          return N.isAddressedNotice(saved) ? replay(sender, saved, notice, states, now) : { entry: null, error: { code: 'ID_CONFLICT' } };
        });
        if (result !== null) return result;
      }
    },
    /** @param {Actor} actor @param {string} id */
    status: (actor, id) => on(actor, id, 'sender'),
    /** @param {Member} actor @param {string} id */
    get: (actor, id) => on(actor, id, 'recipient'),
    /** @param {Member} actor @param {string} id @param {string|null} revision */
    receive: (actor, id, revision) => on(actor, id, 'recipient', (entry, now) => {
      if (revision !== null) throw relayError('INVALID_INPUT', 'a notice receipt takes no revision');
      return N.applyNoticeReceipt(entry, now);
    }),
    /** @param {Actor} actor @param {string} id */
    withdraw: (actor, id) => on(actor, id, 'sender', (entry, now) => N.applyNoticeWithdraw(entry, 'kind' in actor ? 'user' : 'sender', now)),
    /** A notice has no answer to produce or collect: refuse the otherwise authorized caller by kind (R4).
     * @param {Actor} actor @param {string} id @param {Role} role */
    wrongKind: (actor, id, role) => on(actor, id, role, (entry) => ({ entry, changed: false, error: { code: 'NOT_A_QUESTION' } })),
    /** A hint from the eligibility index alone: no registry read, binding probe or write.
     * @param {Member} actor @param {'turn-end'|'mid-turn'} boundary */
    pending: (actor, boundary) => store.hasPending(actor, boundary),
    /** Reserve the boundary's slot for the oldest eligible notices, each only on a fresh alive result for both exact
     * bindings (F23). Each reservation is durable before its row joins the reply; an uncertain binding abstains. A sender
     * found gone or replaced is recorded on the notice, which leaves both boundaries' eligibility for good.
     * @param {Member} actor @param {'turn-end'|'mid-turn'} boundary @param {number} deadline @param {number} limit
     * @param {(rows: import('../types.js').AddressedPrompt[]) => boolean} fits */
    async attempt(actor, boundary, deadline, limit, fits) {
      /** @type {import('../types.js').AddressedPrompt[]} */
      const rows = [];
      const route = noticeRoute(actor.agentId.slice(0, actor.agentId.indexOf(':')), boundary);
      const expired = () => monotonicMs() >= deadline;
      if (limit <= 0 || expired() || route === null) return rows;
      // Candidates come from the eligibility index, a hint revalidated at commit: an empty answer does no binding check or write.
      for (const candidate of store.pendingNotices(actor, boundary)) {
        if (rows.length === limit || expired()) break;
        const row = { id: candidate.id, sender: candidate.route.sender.agentId };
        if (!fits([...rows, row])) break;
        await withBindings([actor, candidate.route.sender], async ([recipientState, senderState], now) => {
          if (expired()) return;
          const lost = N.SENDER_LOST.find((status) => status === senderState);
          if (lost === undefined && (recipientState !== 'alive' || senderState !== 'alive')) return;
          const entry = store.get(candidate.id);
          if (!N.isAddressedNotice(entry) || !isDeepStrictEqual(entry.route.recipient, actor)
            || !isDeepStrictEqual(entry.route.sender, candidate.route.sender)) return;
          if (lost !== undefined) { await commit(N.applyNoticeSenderLost(entry, lost, now)); return; }
          const reserved = N.applyNoticeSlot(entry, SLOTS[boundary], { boundary, route: routeName(route) }, now);
          if (!reserved.changed) return;
          const { error } = await commit(reserved);
          if (reserved.error === null && error === null) rows.push(row);
        }, deadline);
      }
      return rows;
    },
  };
}
