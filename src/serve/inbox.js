// @ts-check
import { readJson } from '../bus/store.js';
import { relayError } from '../protocol.js';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { inboxVisible as publicEntry } from './public-entry.js';
import { createBroadcast } from './broadcast/index.js';
import { createQuietHost } from './quiet-host/index.js';
import { createAddressed } from './addressed.js';
import { boundedQuestion } from '../routes/index.js';
import { isCursor, checkSelection } from './inbox-selection.js';
import { checkBindings } from './binding/index.js';
import { createProcessOps } from '../bus/proc.js';
import { isDeepStrictEqual } from 'node:util';
import { loadStore, writeDurable } from '../interaction/store.js';
import * as L from '../interaction/lifecycle.js';
import {validateOwner} from '../interaction/codex-contract.js';
// The service's inbox (docs/questions.md, "Lifecycle" and "HTTP protocol and guard"): mutations run one at a time,
// the clock is applied to an entry before any write to it, and listeners hear each persisted
// change after the store has it.
const MODES = ['here', 'away'];
/** @param {{stateDir: string, clock?: () => number, io?: typeof fs, expectAnswers: typeof import("../routes/index.js").expectAnswers, onCommit?: (entry: import("../types.js").Entry) => void, addressedAdmission?: boolean, noticeAdmission?: boolean, broadcastAdmission?: boolean,
 *  readAgents?: (timing?: import("../types.js").Deadline) => Promise<Record<string, import("../types.js").Agent>|null>,
 *  quietHost?: import('./hold-membership.js').HoldHost,
 *  probeBindings?: import("./binding/index.js").ProbeBindings,
 *  processOps?: Pick<import("../types.js").ProcessOps,'probe'>}} options */
export async function openInbox({ stateDir, clock = Date.now, io = fs, expectAnswers, onCommit = () => {}, addressedAdmission = false, noticeAdmission = false, broadcastAdmission = false, readAgents = async () => null, processOps = createProcessOps(),
  probeBindings = checkBindings(readAgents, processOps), quietHost: quietHostOptions }) {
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
  let writeGeneration = 0;
  // Start after previously admitted work. A completed lookup gets a FIFO slot;
  // its caller checks visibility and the affected entry again inside that slot.
  /** @template P,T @param {()=>Promise<P>} probe @param {(proof:P,now:number,fresh:boolean)=>T|Promise<T>} apply */
  async function probed(probe, apply) {
    const retry = Symbol();
    for (let attempt = 0; ; attempt++) {
      await chain;
      if (failure) throw failure;
      const proof = await probe();
      const observed = writeGeneration;
      const result = await serial(now => {
        const fresh = observed === writeGeneration;
        if (!fresh && attempt === 0) return retry;
        return apply(proof, now, fresh);
      });
      if (result !== retry) return result;
    }
  }
  /** @template T @param {() => Promise<T>} write */
  async function persist(write) {
    try {
      const result = await write();
      writeGeneration++;
      return result;
    }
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
      const question = boundedQuestion(message);
      const duplicate=store.all().find(e=>e.kind==='question'&&e.question.body.native?.harness==='codex'&&question.body.native?.harness==='codex'&&e.question.body.native.callId===question.body.native.callId);
      if(duplicate&&duplicate.id!==question.id)return {entry:duplicate,error:{code:'ID_CONFLICT'}};
      if (!publicEntry(store.get(question.id))) return { entry: null, error: { code: 'ID_CONFLICT' } };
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
  const addressed = createAddressed({ store, probed, current, commit, persist, list, watchEntries, onCommit, publish },
    { addressedAdmission, noticeAdmission, probeBindings });
  /** @param {string} id */
  const get = (id) => { const entry = store.get(id); return publicEntry(entry) ? entry : null; };
  const inbox = {
    addressed,
    broadcast: quietHostOptions ? createBroadcast({ store, serial, current, commit, clock, processOps },
      { ...quietHostOptions, admission: broadcastAdmission }) : null,
    quietHost: quietHostOptions ? createQuietHost({ store, serial, current, commit, processOps, clock, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } }, quietHostOptions) : null,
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
      if (!publicEntry(store.get(message.id))) return { entry: null, error: { code: 'ID_CONFLICT' } };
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
  await inbox.quietHost?.recover();
  await inbox.sweep();
  return { inbox, rejected };
}
