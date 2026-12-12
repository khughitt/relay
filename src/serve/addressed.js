// @ts-check
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ADDRESS_BATCH, monotonicMs } from '../identity/addressed.js';
import { relayError } from '../protocol.js';
import { checkAddressedQuestion } from '../interaction/message.js';
import * as L from '../interaction/lifecycle.js';
import { boundedQuestion } from '../routes/index.js';
import { checkSelection } from './inbox-selection.js';
import { createAddressedNotices } from './addressed-notice.js';
import { isAddressedNotice } from '../interaction/addressed-notice.js';
/** @typedef {import('../types.js').PeerMember} Member */
/** @typedef {import('../types.js').AddressedActor} Actor */
/** @typedef {import('../types.js').AddressedEntry} AddressedEntry */
/** @param {import('../types.js').Entry|null} entry @param {Member} recipient */
const addressedTo = (entry, recipient) => L.isAddressed(entry) && isDeepStrictEqual(entry.route.addressed.recipient, recipient);
const notFound = () => ({ entry: null, error: { code: 'NOT_FOUND' } });
const KINDS = Object.freeze(['question', 'notice']);
/** A list or watch sees questions only unless it opts into notices, so an existing reader never meets one.
 * @param {unknown} kinds @returns {readonly string[]} */
function checkKinds(kinds) {
  if (kinds === undefined) return ['question'];
  if (!Array.isArray(kinds) || kinds.length === 0 || new Set(kinds).size !== kinds.length || !kinds.every((k) => KINDS.includes(k))) {
    throw relayError('INVALID_INPUT', `kinds must be a nonempty list of distinct entry kinds (${KINDS.join(', ')})`);
  }
  return kinds;
}
/** @param {AddressedEntry} entry */
function routeEvidence(entry) {
  const { recipient, attemptedAt, receivedAt } = entry.route.addressed;
  const candidate = recipient.agentId.startsWith('claude-code:');
  const disposition = entry.state === 'expired' ? 'expired; first boundary unknown'
    : !candidate ? 'unsupported'
    : attemptedAt === null ? 'route unconfirmed' : 'delivery attempted, display unconfirmed';
  return { disposition, manualCoordination: receivedAt === null && entry.state === 'pending' };
}

/** @typedef {import('../types.js').Entry} Entry */
/** @typedef {import('../types.js').InboxEvent} InboxEvent */
/** @typedef {(entry:Entry|null)=>boolean} Visible */
/** @typedef {{since?:number,states?:string[]}} Selection */
/** @param {{
 * store: Awaited<ReturnType<typeof import('../interaction/store.js').loadStore>>['store'],
 * probed:<P,T>(probe:()=>Promise<P>,apply:(proof:P,now:number,fresh:boolean)=>T|Promise<T>)=>Promise<T>,
 * commit:(r:import('../types.js').Result)=>Promise<{entry:Entry,error:import('../types.js').Refusal|null}>,
 * current:(id:string,now:number,visible:Visible)=>Promise<Entry|null>,
 * persist:<T>(write:()=>Promise<T>)=>Promise<T>, list:(selection:Selection,visible:Visible)=>Entry[],
 * watchEntries:(since:number,fn:(e:InboxEvent)=>void,visible:Visible,follow:(e:InboxEvent)=>void)=>{seq:number,unsubscribe:()=>void},
 * onCommit:(entry:Entry)=>void, publish:(event:InboxEvent)=>void
 * }} core
 * @param {{addressedAdmission:boolean, noticeAdmission:boolean,
 * probeBindings:import('./binding/index.js').ProbeBindings}} options */
export function createAddressed({store, probed, commit, current, persist, list, watchEntries, onCommit, publish},
  {addressedAdmission, noticeAdmission, probeBindings: bindings}) {
  /** @template T @param {Member[]} members @param {(states:string[], now:number)=>T|Promise<T>} apply @param {number} [deadline] */
  function withBindings(members, apply, deadline) {
    return probed(async () => deadline !== undefined && monotonicMs() >= deadline ? [] : bindings(members, deadline),
      (states, now, fresh) => apply(fresh ? states : members.map(() => 'unknown'), now));
  }
  /** @param {string} status */
  function requireAlive(status) {
    if (status !== 'alive') throw relayError('BINDING_UNCONFIRMED', `cannot confirm addressed session binding (${status})`);
  }
  /** @param {AddressedEntry} entry @param {string[]} states */
  function statusView(entry, [sender, recipient]) {
    return { entry, routeEvidence: routeEvidence(entry), bindings: {
      sender: sender === 'gone' || sender === 'replaced' ? `sender ${sender}` : sender, recipient,
    } };
  }
  /** Look up an entry of one kind for an exact party (or local recovery as sender), confirm that party's binding,
   * apply the clock and an optional mutation, and return the kind's status view.
   * @param {import('./addressed-notice.js').BoundKind} kind @param {Actor} actor @param {string} id @param {'sender'|'recipient'} role
   * @param {import('./addressed-notice.js').Mutate} [mutate] */
  async function boundOn(kind, actor, id, role, mutate) {
    for (;;) {
      const result = await probed(async () => {
        const saved = store.get(id);
        if (!kind.is(saved) || ('kind' in actor ? role !== 'sender' : !isDeepStrictEqual(actor, kind.party(saved, role)))) return null;
        return { saved, states: await bindings([kind.party(saved, 'sender'), kind.party(saved, 'recipient')]) };
      }, async (proof, now, fresh) => {
        if (!proof) return notFound();
        if (store.get(id) !== proof.saved) return null; // changed during lookup, check visibility and bindings again
        const states = fresh ? proof.states : ['unknown', 'unknown'];
        if (!('kind' in actor)) requireAlive(states[role === 'sender' ? 0 : 1]);
        const entry = /** @type {Entry} */ (await current(id, now, kind.is));
        const result = mutate ? await commit(mutate(entry, now)) : { entry, error: null };
        return { ...kind.view(result.entry, states), error: result.error };
      });
      if (result !== null) return result;
    }
  }
  /** @type {import('./addressed-notice.js').BoundKind} */
  const QUESTION = { is: L.isAddressed, party: (entry, role) => entry.route.addressed[role], view: statusView };
  /** @param {Actor} actor @param {string} id @param {'sender'|'recipient'} role
   * @param {(entry:AddressedEntry, now:number) => import('../types.js').Result} [mutate] */
  const addressedOn = (actor, id, role, mutate) => boundOn(QUESTION, actor, id, role, mutate);
  const notices = createAddressedNotices({ store, probed, commit, bindings, requireAlive, boundOn, withBindings },
    { admission: addressedAdmission && noticeAdmission });
  // An ID names one entry for its whole life, so routing by the saved kind is stable.
  /** @param {string} id */
  const notice = (id) => isAddressedNotice(store.get(id));
  /** @param {Member} actor @param {readonly string[]} kinds @returns {(entry:Entry|null)=>boolean} */
  const visibleTo = (actor, kinds) => (e) => (kinds.includes('question') && addressedTo(e, actor))
    || (kinds.includes('notice') && isAddressedNotice(e) && isDeepStrictEqual(e.route.recipient, actor));
  const addressed = {
    /** @param {Member} sender @param {Member|null} recipient @param {import('../types.js').QuestionMessage|import('../types.js').NoticeMessage} message */
    submit: async (sender, recipient, message) => {
      if (message.kind === 'notice') return notices.submit(sender, recipient, message);
      if (recipient === null) throw relayError('INVALID_INPUT', 'an addressed question needs its recipient binding');
      if (!addressedAdmission) throw relayError('ADMISSION_DISABLED', 'addressed question admission is disabled');
      return withBindings([sender, recipient], async (states, now) => {
        requireAlive(states[0]);
        requireAlive(states[1]);
        if (message.createdAt > now + 1000) throw relayError('INVALID_MESSAGE', 'question createdAt is more than one second ahead');
        checkAddressedQuestion(message, sender.agentId, recipient.agentId);
        const question = boundedQuestion(message);
        const newEntry = L.createAddressedEntry(question, sender, recipient, now);
        const route = newEntry.route.addressed;
        const saved = store.get(question.id);
        if (saved) {
          if (!L.isAddressed(saved) || !L.sameAddressedParties(saved.route.addressed, route) || !isDeepStrictEqual(saved.question, question)) {
            return { entry: null, error: { code: 'ID_CONFLICT' } };
          }
          const currentEntry = (await commit(L.applyClock(saved, now))).entry;
          return { ...statusView(/** @type {AddressedEntry} */ (currentEntry), states), error: null };
        }
        const entry = L.applyClock(newEntry, now).entry;
        const x = question.body.supersedes;
        if (x === null) {
          const result = await commit({ entry, changed: true, error: null });
          return { ...statusView(/** @type {AddressedEntry} */ (result.entry), states), error: result.error };
        }
        const previous = store.get(x);
        if (!L.isAddressed(previous) || !L.sameAddressedParties(previous.route.addressed, route)) {
          return { entry: null, error: { code: 'NOT_SUPERSEDABLE' } };
        }
        const predecessor = await current(x, now, L.isAddressed);
        const refusal = L.checkSupersede(predecessor, question, route);
        if (refusal || entry.state === 'expired') return { entry: null, error: refusal ?? { code: 'EXPIRED' } };
        const [n, w] = await persist(() => store.supersede(entry, L.applySuperseded(/** @type {AddressedEntry} */ (predecessor), entry.id, now).entry));
        for (const changed of [n, w]) { onCommit(changed); publish({ type: 'entry', entry: changed }); }
        return { ...statusView(/** @type {AddressedEntry} */ (n), states), error: null };
      });
    },
    /** @param {Actor} actor @param {string} id */
    status: (actor, id) => notice(id) ? notices.status(actor, id) : addressedOn(actor, id, 'sender'),
    /** @param {Member} actor @param {string} id */
    get: (actor, id) => notice(id) ? notices.get(actor, id) : addressedOn(actor, id, 'recipient'),
    /** @param {Member} actor @param {string} id @param {string|null} revision */
    receive: (actor, id, revision) => notice(id) ? notices.receive(actor, id, revision)
      : addressedOn(actor, id, 'recipient', (e, now) => L.applyAddressedReceipt(e, revision, now)),
    /** @param {Member} actor @param {import('../types.js').AnswerMessage} message */
    answer: (actor, message) => notice(message.correlationId) ? notices.wrongKind(actor, message.correlationId, 'recipient')
      : addressedOn(actor, message.correlationId, 'recipient', (e, now) => L.applyAnswer(e, message, now)),
    /** @param {Actor} actor @param {string} id */
    withdraw: (actor, id) => notice(id) ? notices.withdraw(actor, id) : addressedOn(actor, id, 'sender', (e, now) => {
      const from = 'kind' in actor ? /** @type {const} */ ({ kind: 'user' }) : e.question.from;
      return L.applyWithdraw(e, { schema: 1, id: randomUUID(), kind: 'withdrawal', correlationId: id, from, to: e.question.to,
        createdAt: now, context: e.question.context, body: { reason: from.kind === 'user' ? 'user' : 'asker' } }, now);
    }),
    /** @param {Actor} actor @param {string} id */
    take: (actor, id) => notice(id) ? notices.wrongKind(actor, id, 'sender') : addressedOn(actor, id, 'sender', (e, now) => L.applyTake(e, now, 'kind' in actor ? { kind: 'user' } : e.question.from)),
    /** @param {Member} actor @param {{since?:number,states?:string[],kinds?:unknown}} selection */
    list: async (actor, selection) => {
      checkSelection(selection);
      const visible = visibleTo(actor, checkKinds(selection.kinds));
      return withBindings([actor], ([status]) => {
        requireAlive(status);
        return { seq: store.seq(), entries: list(selection, visible) };
      });
    },
    /** @param {Member} actor @param {number} since @param {(event:import('../types.js').InboxEvent)=>void} fn @param {()=>void} lost @param {unknown} [kinds] */
    watch: async (actor, since, fn, lost, kinds) => {
      const visible = visibleTo(actor, checkKinds(kinds));
      return withBindings([actor], ([status]) => {
        requireAlive(status);
        let active = true, delivery = Promise.resolve();
        const unsubscribe = () => { active = false; registered.unsubscribe(); };
        const registered = watchEntries(since, fn, visible, (event) => {
          delivery = delivery.then(async () => {
            if (!active) return;
            requireAlive((await bindings([actor]))[0]);
            if (active) fn(event);
          }).catch(() => { if (active) { unsubscribe(); lost(); } });
        });
        return { seq: registered.seq, unsubscribe };
      });
    },
    /** Reserve notice slots at one boundary; see ./addressed-notice.js. */
    attemptNotices: notices.attempt,
    /** Whether a notice is eligible for an exact binding at a boundary; a hint the attempt revalidates. */
    pendingNotices: notices.pending,
    /** @param {Member} actor @param {number} deadline @param {number} [limit] */
    attempt: async (actor, deadline, limit = ADDRESS_BATCH) => {
      /** @type {import('../types.js').AddressedPrompt[]} */
      const requests = [];
      const expired = () => monotonicMs() >= deadline;
      if (!actor.agentId.startsWith('claude-code:') || expired()) return { requests };
      const candidates = await withBindings([actor], ([status]) => {
        if (expired()) return [];
        requireAlive(status);
        return store.all().filter(e => L.isAddressed(e) && addressedTo(e, actor) && e.state === 'pending'
          && e.route.addressed.receivedAt === null);
      }, deadline);
      for (const candidate of candidates) {
        if (requests.length === limit || expired()) break;
        if (!L.isAddressed(candidate)) continue;
        const sender = candidate.route.addressed.sender;
        await withBindings([actor, sender], async ([recipientState, senderState], now) => {
          if (expired()) return;
          requireAlive(recipientState);
          if (senderState === 'gone' || senderState === 'replaced') return;
          const entry = store.get(candidate.id);
          if (!L.isAddressed(entry) || !L.sameAddressedParties(candidate.route.addressed, entry.route.addressed)) return;
          const attempt = L.applyAddressedAttempt(entry, now);
          if (!attempt.changed) return;
          await commit(attempt);
          requests.push({ id: entry.id, sender: sender.agentId });
        }, deadline);
      }
      return { requests };
    },
  };
  return addressed;
}
