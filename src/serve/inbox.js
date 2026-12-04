// @ts-check
import { relayError, readJson } from '../interaction/support.js';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ADDRESS_BATCH, bindingStatus, monotonicMs, requireBinding } from '../identity/addressed.js';
import { createProcessOps } from '../bus/proc.js';
import { checkAddressedQuestion } from '../interaction/message.js';
import { isDeepStrictEqual } from 'node:util';
import { loadStore, writeDurable } from '../interaction/store.js';
import * as L from '../interaction/lifecycle.js';
import { expiryLimit } from '../routes/index.js';
import {validateOwner} from './codex/owner.js';
// The service's inbox (docs/questions.md, "Lifecycle" and "HTTP protocol and guard"): every operation runs one at a time on a promise chain,
// the clock is applied to an entry before any write to it, and listeners hear each persisted
// change after the store has it.
const MODES = ['here', 'away'];
/** @typedef {import('../types.js').PeerMember} Member */
/** @typedef {import('../types.js').AddressedActor} Actor */
/** @typedef {import('../types.js').AddressedEntry} AddressedEntry */
/** @param {import('../types.js').Entry|null} entry */
const publicEntry = (entry) => !L.isAddressed(entry);
/** @param {import('../types.js').Entry|null} entry @param {Member} recipient */
const addressedTo = (entry, recipient) => L.isAddressed(entry) && isDeepStrictEqual(entry.route.addressed.recipient, recipient);
const notFound = () => ({ entry: null, error: { code: 'NOT_FOUND' } });
/** @param {AddressedEntry} entry */
function routeEvidence(entry) {
  const { recipient, attemptedAt, receivedAt } = entry.route.addressed;
  const candidate = recipient.agentId.startsWith('claude-code:');
  const disposition = entry.state === 'expired' ? 'expired; first boundary unknown'
    : !candidate ? 'unsupported'
    : attemptedAt === null ? 'route unconfirmed' : 'delivery attempted, display unconfirmed';
  return { disposition, manualCoordination: receivedAt === null && entry.state === 'pending' };
}
// docs/questions.md ("Local socket protocol"): an asker's own expiry is lowered to createdAt plus its route's maximum. The clamp
// depends on the message alone, so an identical resend clamps to the stored question and reattaches.
/** @param {import("../types.js").QuestionMessage} message */
function bounded(message) {
  const latest = message.createdAt + expiryLimit(message);
  return message.body.expiresAt <= latest ? message : { ...message, body: { ...message.body, expiresAt: latest } };
}
// A cursor or state filter a client sends is refused when invalid, never widened to everything.
const ENTRY_STATES = Object.freeze([...new Set([...L.QUESTION_STATES, 'active', 'expired'])]);
/** @param {number} v */
const isCursor = (v) => Number.isSafeInteger(v) && v >= 0;
/** @param {{since?: number, states?: string[]}} selection */
function checkSelection({ since, states }) {
  if (since !== undefined && !isCursor(since)) throw relayError('INVALID_INPUT', 'since must be a nonnegative sequence');
  if (states !== undefined && !(Array.isArray(states) && states.every((state) => ENTRY_STATES.includes(state)))) {
    throw relayError('INVALID_INPUT', `states must be an array of entry states (${ENTRY_STATES.join(', ')})`);
  }
}
/** @param {{stateDir: string, clock?: () => number, io?: typeof fs, expectAnswers: typeof import("../routes/index.js").expectAnswers, onCommit?: (entry: import("../types.js").Entry) => void, addressedAdmission?: boolean,
 *  readAgents?: (timing?: import("../types.js").Deadline) => Promise<Record<string, import("../types.js").Agent>|null>,
 *  processOps?: Pick<import("../types.js").ProcessOps,'probe'>}} options */
export async function openInbox({ stateDir, clock = Date.now, io = fs, expectAnswers, onCommit = () => {}, addressedAdmission = false, readAgents = async () => null, processOps = createProcessOps() }) {
  const { store, rejected } = await loadStore(stateDir, { io, now: clock() });
  const presencePath = join(stateDir, 'presence.json');
  const saved = await readJson(presencePath, { io });
  if (saved !== undefined && !(saved?.schema === 1 && MODES.includes(saved.mode) && Number.isSafeInteger(saved.updatedAt) && saved.updatedAt >= 0)) throw relayError('CORRUPT_STATE', 'invalid presence file');
  let presence = saved ? { mode: saved.mode, updatedAt: saved.updatedAt } : { mode: 'here', updatedAt: 0 };
  /** @type {Set<(event: import("../types.js").InboxEvent) => void>} */
  const listeners = new Set();
  // Fail-stop: after any failed write the in-memory state may disagree with the disk (a
  // replacement saved, its predecessor not yet withdrawn). Nothing more is served; the service
  // exits on `halted`, and the next start reconciles from disk before accepting a request.
  let failure = /** @type {Error|null} */ (null);
  /** @type {PromiseWithResolvers<Error>} */
  const halted = Promise.withResolvers();
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();
  /** @template T @param {(now: number) => T|Promise<T>} fn @returns {Promise<T>} */
  const serial = (fn) => {
    const run = chain.then(() => { if (failure) throw failure; return fn(clock()); });
    chain = run.catch(() => {});
    return run;
  };
  /** @template T @param {() => Promise<T>} write */
  async function persist(write) {
    try { return await write(); }
    catch (cause) { failure = relayError('STORE_FAILED', 'an inbox write failed; relay serve must restart', cause); halted.resolve(failure); throw failure; }
  }
  /** @param {import("../types.js").InboxEvent} event */
  const publish = (event) => { for (const fn of listeners) fn(event); };
  /** @param {import("../types.js").Result} result */
  async function commit(result) {
    if (!result.changed) return { entry: result.entry, error: result.error };
    const entry = await persist(() => store.put(result.entry));
    onCommit(entry); publish({ type: 'entry', entry });
    return { entry, error: result.error };
  }
  /** @param {{since?:number,states?:string[]}} [selection] @param {(entry:import('../types.js').Entry|null) => boolean} [visible] */
  const list = ({ since, states } = {}, visible = publicEntry) => store.all().filter((e) => visible(e)
    && (!L.isTerminal(e) || (since !== undefined && e.seq > since)) && (!states || states.includes(e.state)));
  /** @param {string} id @param {number} now @param {(entry:import('../types.js').Entry|null) => boolean} [visible] */
  async function current(id, now, visible = publicEntry) {
    const entry = store.get(id);
    return entry && visible(entry) ? (await commit(L.applyClock(entry, now))).entry : null;
  }
  /** @param {number} since @param {(event:import('../types.js').InboxEvent)=>void} fn @param {(entry:import('../types.js').Entry|null)=>boolean} visible
   * @param {(event:import('../types.js').InboxEvent)=>void} [follow] */
  function watchEntries(since, fn, visible, follow = fn) {
    if (!isCursor(since)) throw relayError('INVALID_INPUT', 'since must be a nonnegative sequence');
    for (const entry of list({ since }, visible)) if (entry.seq > since) fn({ type: 'entry', entry });
    const listener = (/** @type {import('../types.js').InboxEvent} */ event) => {
      if (event.type === 'entry' ? visible(event.entry) : visible === publicEntry) follow(event);
    };
    listeners.add(listener);
    return { seq: store.seq(), unsubscribe: () => listeners.delete(listener) };
  }
  /** @param {string} id @param {(entry: import("../types.js").Entry, now: number) => import("../types.js").Result} fn */
  const on = (id, fn) => serial(async (now) => {
    const entry = await current(id, now);
    return entry ? commit(fn(entry, now)) : { entry: null, error: { code: 'NOT_FOUND' } };
  });
    /** @param {import("../types.js").QuestionMessage} message @param {import("../types.js").QuestionRoute} route @returns {Promise<import("../types.js").InboxResult>} */
  const askWithRoute = (message, route) => serial(async (now) => {
      const {handback}=route,waiter=route.connector?null:route.waiter;
      const detached = message.body.native === null;
      if (detached && (waiter !== null || handback !== false || message.from.kind !== 'agent' || message.to.kind !== 'user'
        || message.createdAt > now + 1000)) throw relayError('INVALID_MESSAGE', 'detached ask requires an agent sender, user recipient, null waiter, false handback, and createdAt no more than one second ahead');
      const question = bounded(message);
      const duplicate=store.all().find(e=>e.kind==='question'&&e.question.body.native?.harness==='codex'&&question.body.native?.harness==='codex'&&e.question.body.native.callId===question.body.native.callId);
      if(duplicate&&duplicate.id!==question.id)return {entry:duplicate,error:{code:'ID_CONFLICT'}};
      if (L.isAddressed(store.get(question.id))) return { entry: null, error: { code: 'ID_CONFLICT' } };
      const existing = await current(question.id, now);
      if(existing?.kind==='question'&&route.connector&&!isDeepStrictEqual(existing.route.connector,route.connector))return {entry:existing,error:{code:'OWNER_CONFLICT'}};
      if (existing) return existing.kind === 'question' && isDeepStrictEqual(existing.question, question)
        ? { entry: existing, error: null } : { entry: existing, error: { code: 'ID_CONFLICT' } };
      if (presence.mode === 'here' && !detached) return { passthrough: true };
      const entry = L.applyClock({...L.createEntry(question, { handback, waiter, now }),route}, now).entry;
      const x = question.body.supersedes;
      if (x === null) return commit({ entry, changed: true, error: null });
      if (entry.state === 'expired') {
        const saved = store.get(x), predecessor = saved && publicEntry(saved) ? L.applyClock(saved, now).entry : null;
        return { entry: null, error: L.checkSupersede(predecessor, question) ?? { code: 'EXPIRED' } };
      }
      const predecessor = await current(x, now), refusal = L.checkSupersede(predecessor, question);
      if (refusal) return { entry: null, error: refusal };
      const [n, w] = await persist(() => store.supersede(entry, L.applySuperseded(/** @type {import("../types.js").QuestionEntry} */ (predecessor), entry.id, now).entry));
      for (const e of [n, w]) { onCommit(e); publish({ type: 'entry', entry: e }); }
      return { entry: n, error: null };
    });
  /** @param {import('../types.js').Deadline} [timing] */
  async function registry(timing) {
    try { return await readAgents(timing); } catch { return null; }
  }
  /** @param {AddressedEntry} entry @param {Record<string,import('../types.js').Agent>|null} rows */
  function statusView(entry, rows) {
    const { sender, recipient } = entry.route.addressed;
    const state = bindingStatus(sender, rows, processOps);
    return { entry, routeEvidence: routeEvidence(entry), bindings: {
      sender: state === 'gone' || state === 'replaced' ? `sender ${state}` : state,
      recipient: bindingStatus(recipient, rows, processOps),
    } };
  }
  /** @param {Member} member */
  async function currentBinding(member) {
    const rows = await registry();
    requireBinding(member, rows, processOps);
    return rows;
  }
  /** @param {Actor} actor @param {string} id @param {'sender'|'recipient'} role
   * @param {(entry:AddressedEntry, now:number) => import('../types.js').Result} [mutate] */
  const addressedOn = (actor, id, role, mutate) => serial(async () => {
    const saved = store.get(id);
    if (!L.isAddressed(saved) || ('kind' in actor ? role !== 'sender' : !isDeepStrictEqual(actor, saved.route.addressed[role]))) return notFound();
    const rows = 'kind' in actor ? await registry() : await currentBinding(actor);
    const now = clock();
    const e = await current(id, now, L.isAddressed);
    if (!L.isAddressed(e)) return notFound();
    const result = mutate ? await commit(mutate(e, now)) : { entry: e, error: null };
    return { ...statusView(/** @type {AddressedEntry} */ (result.entry), rows), error: result.error };
  });
  const addressed = {
    /** @param {Member} sender @param {Member} recipient @param {import('../types.js').QuestionMessage} message */
    submit: (sender, recipient, message) => serial(async () => {
      if (!addressedAdmission) throw relayError('ADMISSION_DISABLED', 'addressed question admission is disabled');
      const rows = await currentBinding(sender);
      requireBinding(recipient, rows, processOps);
      const now = clock();
      if (message.createdAt > now + 1000) throw relayError('INVALID_MESSAGE', 'question createdAt is more than one second ahead');
      checkAddressedQuestion(message, sender.agentId, recipient.agentId);
      const question = bounded(message);
      const newEntry = L.createAddressedEntry(question, sender, recipient, now);
      const route = newEntry.route.addressed;
      const saved = store.get(question.id);
      if (saved) {
        if (!L.isAddressed(saved) || !L.sameAddressedParties(saved.route.addressed, route) || !isDeepStrictEqual(saved.question, question)) {
          return { entry: null, error: { code: 'ID_CONFLICT' } };
        }
        const currentEntry = (await commit(L.applyClock(saved, now))).entry;
        return { ...statusView(/** @type {AddressedEntry} */ (currentEntry), rows), error: null };
      }
      const entry = L.applyClock(newEntry, now).entry;
      const x = question.body.supersedes;
      if (x === null) {
        const result = await commit({ entry, changed: true, error: null });
        return { ...statusView(/** @type {AddressedEntry} */ (result.entry), rows), error: result.error };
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
      return { ...statusView(/** @type {AddressedEntry} */ (n), rows), error: null };
    }),
    /** @param {Actor} actor @param {string} id */
    status: (actor, id) => addressedOn(actor, id, 'sender'),
    /** @param {Member} actor @param {string} id */
    get: (actor, id) => addressedOn(actor, id, 'recipient'),
    /** @param {Member} actor @param {string} id @param {string|null} revision */
    receive: (actor, id, revision) => addressedOn(actor, id, 'recipient', (e, now) => L.applyAddressedReceipt(e, revision, now)),
    /** @param {Member} actor @param {import('../types.js').AnswerMessage} message */
    answer: (actor, message) => addressedOn(actor, message.correlationId, 'recipient', (e, now) => L.applyAnswer(e, message, now)),
    /** @param {Actor} actor @param {string} id */
    withdraw: (actor, id) => addressedOn(actor, id, 'sender', (e, now) => {
      const from = 'kind' in actor ? /** @type {const} */ ({ kind: 'user' }) : e.question.from;
      return L.applyWithdraw(e, { schema: 1, id: randomUUID(), kind: 'withdrawal', correlationId: id, from, to: e.question.to,
        createdAt: now, context: e.question.context, body: { reason: from.kind === 'user' ? 'user' : 'asker' } }, now);
    }),
    /** @param {Actor} actor @param {string} id */
    take: (actor, id) => addressedOn(actor, id, 'sender', (e, now) => L.applyTake(e, now, 'kind' in actor ? { kind: 'user' } : e.question.from)),
    /** @param {Member} actor @param {{since?:number,states?:string[]}} selection */
    list: (actor, selection) => serial(async () => {
      checkSelection(selection);
      await currentBinding(actor);
      return { seq: store.seq(), entries: list(selection, (e) => addressedTo(e, actor)) };
    }),
    /** @param {Member} actor @param {number} since @param {(event:import('../types.js').InboxEvent)=>void} fn @param {()=>void} lost */
    watch: (actor, since, fn, lost) => serial(async () => {
      await currentBinding(actor);
      let active = true, delivery = Promise.resolve();
      const unsubscribe = () => { active = false; registered.unsubscribe(); };
      const registered = watchEntries(since, fn, (e) => addressedTo(e, actor), (event) => {
        delivery = delivery.then(async () => {
          if (!active) return;
          await currentBinding(actor);
          if (active) fn(event);
        }).catch(() => { if (active) { unsubscribe(); lost(); } });
      });
      return { seq: registered.seq, unsubscribe };
    }),
    /** @param {Member} actor @param {number} deadline */
    attempt: (actor, deadline) => serial(async () => {
      /** @type {import('../types.js').AddressedPrompt[]} */
      const requests = [];
      if (!actor.agentId.startsWith('claude-code:') || monotonicMs() >= deadline) return { requests };
      const timing = { clock: monotonicMs, deadline };
      const rows = await registry(timing);
      if (monotonicMs() >= deadline) return { requests };
      requireBinding(actor, rows, processOps, timing);
      for (const e of store.all()) {
        if (requests.length === ADDRESS_BATCH || monotonicMs() >= deadline) break;
        if (!L.isAddressed(e) || !addressedTo(e, actor) || e.state !== 'pending' || e.route.addressed.receivedAt !== null) continue;
        const sender = e.route.addressed.sender;
        if (['gone', 'replaced'].includes(bindingStatus(sender, rows, processOps, timing))) continue;
        if (monotonicMs() >= deadline) break;
        const attempt = L.applyAddressedAttempt(e, clock());
        if (!attempt.changed) continue;
        await commit(attempt);
        requests.push({ id: e.id, sender: sender.agentId });
      }
      return { requests };
    }),
  };
  /** @param {string} id */
  const get = (id) => { const entry = store.get(id); return publicEntry(entry) ? entry : null; };
  const inbox = {
    addressed,
    /** @param {import('../types.js').QuestionMessage} message @param {{handback:boolean,waiter:import('../types.js').Handle|null}} route */
    ask:async(message,route)=>{if(message.body.native?.harness==='codex')throw relayError('UNSUPPORTED_ROUTE','Codex ownership is internal');return askWithRoute(message,route);},
    /** @param {import('../types.js').QuestionMessage} message @param {import('../types.js').CodexOwner} owner */
    codexAsk:async(message,owner)=>askWithRoute(message,{handback:true,connector:validateOwner(owner,message),terminal:false}),
    /** @param {string} id @param {import('../types.js').CodexOwner} owner */
    codexHanded:(id,owner)=>on(id,(e,now)=>L.applyCodexHanded(/** @type {import('../types.js').QuestionEntry} */ (e),owner,now)),
    /** @param {string} id @param {import('../types.js').CodexOwner} owner @param {string} reason */
    codexGone:(id,owner,reason)=>on(id,(e,now)=>L.applyCodexGone(/** @type {import('../types.js').QuestionEntry} */ (e),owner,reason,now)),
    /** @param {string} id @param {import('../types.js').CodexOwner} owner @param {{answers:import('../types.js').CodexAnswers|null,terminal:boolean}} proof */
    codexObserve:(id,owner,proof)=>on(id,(e,now)=>{
      if(e.kind!=='question')return {entry:e,changed:false,error:{code:'NOT_A_QUESTION'}};
      const matches=proof.answers!==null&&e.answer!==null&&isDeepStrictEqual(expectAnswers(e),proof.answers);
      return L.applyCodexObserve(e,owner,{...proof,matches},now);
    }),
    retained:()=>store.all(),
    /** @param {string} id @param {import("../types.js").AnswerMessage} message */
    answer: (id, message) => on(id, (e, now) => e.kind === 'question' ? L.applyAnswer(e, message, now) : { entry: e, changed: false, error: { code: 'NOT_A_QUESTION' } }),
    /** @param {string} id @param {import("../types.js").DeferMessage} message */
    defer: (id, message) => on(id, (e, now) => e.kind === 'question' ? L.applyDefer(e, message, now) : { entry: e, changed: false, error: { code: 'NOT_A_QUESTION' } }),
    /** @param {string} id @param {import("../types.js").WithdrawalMessage} message */
    withdraw: (id, message) => on(id, (e, now) => e.kind === 'question' ? L.applyWithdraw(e, message, now) : { entry: e, changed: false, error: { code: 'NOT_A_QUESTION' } }),
    /** @param {string} id @param {import("../types.js").Handle|null} waiter */
    handed: (id, waiter) => on(id, (e, now) => e.kind === 'question' ? L.applyHanded(e, waiter, now) : { entry: e, changed: false, error: { code: 'NOT_A_QUESTION' } }),
    /** @param {string} id */
    take: (id) => on(id, (e, now) => L.applyTake(e, now)),
    /** @param {string} id */
    askerGone: (id) => on(id, (e, now) => e.kind === 'question' ? L.applyAskerGone(e, now) : { entry: e, changed: false, error: { code: 'NOT_A_QUESTION' } }),
    /** @param {string} id */
    seen: (id) => on(id, (e, now) => e.kind === 'notice' ? L.applySeen(e, now) : { entry: e, changed: false, error: { code: 'NOT_A_NOTICE' } }),
    /** @param {{harness: string, callId: string, observed: Record<string, string>}} observation */
    confirm: ({ harness, callId, observed }) => serial(async (now) => {
      if(harness==='codex')throw relayError('UNSUPPORTED_ROUTE','Codex receipt is internal');
      const found = store.all().find((e) => e.kind === 'question' && e.question.body.native?.harness === harness && e.question.body.native.callId === callId);
      if (!found) return { entry: null, error: { code: 'NOT_FOUND' } };
      const e = /** @type {import("../types.js").QuestionEntry} */ (await current(found.id, now));
      const matches = e.answer !== null && isDeepStrictEqual(expectAnswers(e), observed);
      return commit(L.applyConfirm(e, { matches, observed }, now));
    }),
    /** @param {import("../types.js").NoticeMessage} message */
    notify: (message) => serial(async (now) => {
      if (L.isAddressed(store.get(message.id))) return { entry: null, error: { code: 'ID_CONFLICT' } };
      const existing = await current(message.id, now);
      if (existing) return existing.kind === 'notice' && isDeepStrictEqual(existing.notice, message)
        ? { entry: existing, error: null } : { entry: existing, error: { code: 'ID_CONFLICT' } };
      return commit({ entry: L.applyClock(L.createNotice(message, { now }), now).entry, changed: true, error: null });
    }),
    sweep: () => serial(async (now) => { for (const e of store.all()) await commit(L.applyClock(e, now)); }),
    prune: () => serial((now) => persist(() => store.prune(now))),
    nextDeadline: () => { const due = store.all().map(L.nextDeadline).filter((d) => d !== null); return due.length ? Math.min(...due) : null; },
    // Internal checks can read directly. Client reads queue behind pending writes.
    list: (/** @type {{since?:number,states?:string[]}} */ selection) => list(selection),
    get,
    seq: () => store.seq(),
    /** @param {string} id */
    fetch: (id) => serial(() => get(id)),
    /** @param {{since?: number, states?: string[]}} [selection] */
    snapshot: ({ since, states } = {}) => serial(() => { checkSelection({ since, states }); return { seq: store.seq(), entries: list({ since, states }) }; }),
    // Replays the entries changed after `since` through fn, then subscribes fn, in one queued
    // step: nothing published in between is lost or reordered.
    /** @param {number} since @param {(event: import("../types.js").InboxEvent) => void} fn */
    watch: (since, fn) => serial(() => watchEntries(since, fn, publicEntry)),
    halted: halted.promise,
    subscribers: () => listeners.size, // diagnostic: tests assert no listener outlives its client
    presence: () => presence,
    /** @param {string} mode */
    setPresence: (mode) => serial(async (now) => {
      if (!MODES.includes(mode)) throw relayError('INVALID_INPUT', `presence must be here or away, got ${JSON.stringify(mode)}`);
      const next = { mode, updatedAt: now };
      await persist(() => writeDurable(presencePath, `${JSON.stringify({ schema: 1, ...next })}\n`, { io }));
      presence = next; publish({ type: 'presence', presence });
      return presence;
    }),
    /** @param {(event: import("../types.js").InboxEvent) => void} fn */
    subscribe: (fn) => {
      /** @param {import('../types.js').InboxEvent} event */
      const listener = (event) => { if (event.type !== 'entry' || publicEntry(event.entry)) fn(event); };
      listeners.add(listener); return () => listeners.delete(listener);
    },
    idle: () => serial(async () => {}),
  };
  await inbox.sweep();
  return { inbox, rejected };
}
