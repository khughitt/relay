// @ts-check
// Service operations for addressed notices (records relay/docs/specs/addressed-session-notices.md, "One notice, one
// recipient"): admission behind both addressed gates, replay by the still-bound sender, recipient reads and receipt,
// and sender or local-recovery status and withdrawal. Callers reach these through ./addressed.js, which routes by kind.
import { isDeepStrictEqual } from 'node:util';
import { relayError } from '../protocol.js';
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

/** @param {NoticeEntry} entry */
function routeEvidence(entry) {
  // No route reports readiness in this plan (R6); the route table refines unsupported harnesses.
  return { disposition: 'route unconfirmed', manualCoordination: entry.state === 'pending' && entry.route.receivedAt === null };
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
 * bindings:import('./binding/index.js').ProbeBindings, requireAlive:(status:string)=>void, boundOn:BoundOn
 * }} core
 * @param {{admission:boolean}} options admission is true only when both addressed and notice admission are on */
export function createAddressedNotices({ store, probed, commit, bindings, requireAlive, boundOn }, { admission }) {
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
  };
}
