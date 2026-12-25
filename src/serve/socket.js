// @ts-check
import { ensurePrivateDir } from '../bus/store.js';
import { relayError } from '../protocol.js';
import { ADDRESS_BATCH, validateMember } from '../identity/addressed.js';
import { validateHandle } from '../handle.js';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateMessage } from '../interaction/message.js';
import { isUuid } from '../interaction/shape.js';
import { requestLineReader } from './lines.js';
import {publicView} from './public-entry.js';
import { checkSocketPath } from './socket-path.js';
import { checkNoticeSelector, withinReply } from './addressed-notice.js';
import { MESSAGE_SCHEMA, negotiate } from './public-inbox/index.js';
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
/** @typedef {import("node:net").Socket & {waiting: Map<string, Owner>, barrier?: Promise<void>, watching?: boolean, unwatch?: () => void, quietWait?: {id:string, attachmentId:string, unsubscribe:()=>void}}} ServiceSocket */
/** @typedef {{socket: ServiceSocket, previous: Owner|null|undefined, accepted: boolean, refused: boolean}} Owner */
// relay serve's local socket (docs/questions.md, "Local socket protocol"). A connection that asked a question is that
// question's waiter: it receives a state line on every transition, and its close is the asker's
// death unless the service itself is closing.
/** @param {import("node:net").Socket} socket @param {unknown} value @param {boolean} [addressed] */
const send = (socket, value, addressed = false) => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(addressed ? value : publicView(value))}\n`);
};
/** @template {import("../types.js").Message["kind"]} K @param {import("../types.js").Message} message @param {K} expected @returns {Extract<import("../types.js").Message, {kind: K}>} */
const kind = (message, expected) => { if (message.kind !== expected) throw relayError('INVALID_MESSAGE', `expected a ${expected} message`); return /** @type {Extract<import("../types.js").Message, {kind: K}>} */ (message); };
/** @param {unknown} id @returns {string} */
function addressedId(id) {
  if (typeof id !== 'string' || !isUuid(id)) throw relayError('INVALID_INPUT', 'addressed operation needs a question UUID');
  return id;
}
/** @param {unknown} value @returns {import('../types.js').AddressedActor} */
const recoverableActor = (value) => isDeepStrictEqual(value, { kind: 'local-user' })
  ? { kind: 'local-user' } : validateMember(value);
/** @type {Record<string,string[]>} */
const quietFields = Object.fromEntries(Object.entries({
  open: 'actor id deadline expiresAt exemption', extend: 'actor id operationId revision expiresAt', close: 'actor id operationId',
  status: 'actor id verified', watch: 'actor id', lookup: 'agentId', received: 'actor id', check: 'actor id',
  wait: 'actor id attachmentId process', detach: 'actor id attachmentId process releasedRevision',
  enter: 'id launcher label', leave: 'id',
}).map(([op, fields]) => [`quiet-host.${op}`, fields.split(' ')]));
const broadcastFields = Object.fromEntries(Object.entries({
  open: 'actor id proposal', lookup: 'actor', read: 'actor id', status: 'actor id',
  received: 'actor id revision operationId', close: 'actor id revision operationId',
  decide: 'actor id revision operationId receiptId decision reason', check: 'actor id revision operationId recipient',
  enter: 'actor id revision scope',
}).map(([op, fields]) => [`broadcast.${op}`, fields.split(' ')]));
/** @param {{inbox: import("../types.js").Inbox, socketPath: string, processOps: import("../types.js").ProcessOps, reattachMs?: number, log: (line: string) => void}} options */
export async function serveSocket({ inbox, socketPath, processOps, reattachMs = 10000, log }) {
  checkSocketPath(socketPath);
  await ensurePrivateDir(dirname(socketPath));
  let existing;
  try { existing = await fs.lstat(socketPath); } catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught); if (error.code !== 'ENOENT') throw error; }
  if (existing && (!existing.isSocket() || existing.uid !== (/** @type {() => number} */ (process.getuid))() || (existing.mode & 0o7777) !== 0o600)) {
    throw relayError('IO_ERROR', 'service socket must be privately owned with safe type and mode');
  }
  await fs.rm(socketPath, { force: true }); // the caller holds the service lock: no live server owns this path
  /** @type {Map<string, Owner>} */
  const waiters = new Map();
  /** @type {Set<ServiceSocket>} */
  const sockets = new Set();
  let closing = false, closed;
  const pending = new Set();
  /** @param {import("../types.js").Failure} error */
  const report = (error) => log(`${error.code ?? 'ERROR'}: ${error.message}`);
  /** @param {string} id @param {Owner} owner */
  const gone = (id, owner) => {
    if (closing || waiters.get(id) !== owner) return;
    waiters.delete(id);
    return inbox.askerGone(id).catch(report);
  };
  /** @param {string} id @param {Owner} owner */
  const restore = (id, owner) => {
    owner.refused = true;
    if (waiters.get(id) !== owner) return;
    let previous = owner.previous;
    while (previous?.refused) previous = previous.previous;
    if (previous) {
      waiters.set(id, previous);
      if (previous.accepted && previous.socket.destroyed) gone(id, previous);
    } else waiters.delete(id);
  };
  /** @param {string} id */
  const acceptedOwner = (id) => {
    let owner = /** @type {Owner|null|undefined} */ (waiters.get(id));
    while (owner && !owner.accepted) owner = owner.previous;
    return owner;
  };
  const unsubscribe = inbox.subscribe((event) => {
    if (event.type !== 'entry') return;
    const owner = acceptedOwner(event.entry.id) ?? waiters.get(event.entry.id);
    if (owner) send(owner.socket, { type: 'state', entry: event.entry });
  });
  /** @param {ServiceSocket} socket @param {() => Promise<{seq:number, unsubscribe:()=>void}>} watch */
  async function registerWatch(socket, watch) {
    if (socket.watching) throw relayError('INVALID_REQUEST', 'this connection already watches');
    socket.watching = true;
    try {
      const { seq, unsubscribe } = await watch();
      if (socket.destroyed) unsubscribe();
      else socket.unwatch = unsubscribe;
      return { seq };
    } catch (error) { socket.watching = false; throw error; }
  }
  const quietHost = () => {
    if (!inbox.quietHost) throw relayError('VERIFIER_UNAVAILABLE', 'quiet-host service is unavailable');
    return inbox.quietHost;
  };
  const broadcast = () => {
    if (!inbox.broadcast) throw relayError('VERIFIER_UNAVAILABLE', 'broadcast service is unavailable');
    return inbox.broadcast;
  };
  /** @type {Record<string, (req: Record<string, any>, socket: ServiceSocket) => unknown>} */
  const handlers = {
    // Stateless and optional: a connection that never sends it is served the same.
    hello: (req) => ({ protocol: negotiate(req.protocols), schema: MESSAGE_SCHEMA, relay: version }),
    'broadcast.open': (req) => broadcast().open(req),
    'broadcast.lookup': (req) => broadcast().lookup(req),
    'broadcast.read': (req) => broadcast().read(req),
    'broadcast.status': (req) => broadcast().status(req),
    'broadcast.received': (req) => broadcast().received(req),
    'broadcast.decide': (req) => broadcast().decide(req),
    'broadcast.enter': (req) => broadcast().enter(req),
    'broadcast.check': (req) => broadcast().check(req),
    'broadcast.close': (req) => broadcast().close(req),
    'quiet-host.open': (req) => quietHost().open({ actor: req.actor, id: req.id, deadline: req.deadline, expiresAt: req.expiresAt, exemption: req.exemption }),
    'quiet-host.extend': (req) => quietHost().extend({ actor: req.actor, id: req.id, operationId: req.operationId, revision: req.revision, expiresAt: req.expiresAt }),
    'quiet-host.wait': async (req, socket) => {
      if (socket.quietWait) throw relayError('INVALID_REQUEST', 'connection already attached to a hold');
      const { reply, unsubscribe } = await quietHost().wait({ actor: req.actor, id: req.id, attachmentId: req.attachmentId, process: req.process },
        (value) => send(socket, { type: 'quiet-host.closed', ...value }));
      if (socket.destroyed) unsubscribe();
      else socket.quietWait = { id: reply.id, attachmentId: reply.attachmentId, unsubscribe };
      return reply;
    },
    'quiet-host.detach': async (req, socket) => {
      const result = await quietHost().detach({ actor: req.actor, id: req.id, attachmentId: req.attachmentId, process: req.process,
        releasedRevision: req.releasedRevision });
      if (socket.quietWait?.id === result.id && socket.quietWait?.attachmentId === result.attachmentId) {
        socket.quietWait.unsubscribe();
        delete socket.quietWait;
      }
      return result;
    },
    'quiet-host.lookup': (req) => quietHost().lookup(req.agentId),
    'quiet-host.status': (req) => {
      if (req.verified !== undefined && typeof req.verified !== 'boolean') throw relayError('INVALID_INPUT', 'verified must be boolean');
      return quietHost().status({ actor: req.actor, id: req.id, verified: req.verified });
    },
    'quiet-host.watch': (req, socket) => registerWatch(socket,
      () => quietHost().watch({ actor: req.actor, id: req.id }, (status) => send(socket, { type: 'quiet-host.status', status }),
        () => socket.destroy())),
    'quiet-host.received': (req) => quietHost().memberEvent({ actor: req.actor, id: req.id }, true),
    'quiet-host.check': (req) => quietHost().memberEvent({ actor: req.actor, id: req.id }, false),
    'quiet-host.close': (req) => quietHost().close({ actor: req.actor, id: req.id, operationId: req.operationId }),
    'quiet-host.enter': (req) => quietHost().enter({ id: req.id, launcher: req.launcher, label: req.label }),
    'quiet-host.leave': (req) => quietHost().leave({ id: req.id }),
    async ask(req, socket) {
      const message = kind(validateMessage(req.message), 'question');
      if (typeof req.handback !== 'boolean') throw relayError('INVALID_MESSAGE', 'ask needs a boolean handback');
      if (message.body.native === null) {
        if (req.waiter !== null) throw relayError('INVALID_MESSAGE', 'detached ask needs a null waiter');
        return inbox.ask(message, { handback: req.handback, waiter: null });
      }
      const waiter = validateHandle(req.waiter);
      /** @type {Owner} */
      const owner = { socket, previous: waiters.get(message.id), accepted: false, refused: false };
      waiters.set(message.id, owner);
      let result;
      try { result = await inbox.ask(message, { handback: req.handback, waiter }); }
      catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught); restore(message.id, owner); throw error; }
      if (!result.passthrough && !result.error && !isDeepStrictEqual((/** @type {import("../types.js").QuestionEntry} */ (result.entry)).route.waiter, waiter)) {
        result = { ...result, error: { code: 'NOT_WAITER' } };
      }
      if (result.passthrough || result.error) restore(message.id, owner);
      else {
        owner.accepted = true; owner.previous = /** @type {Owner|null|undefined} */ (null);
        socket.waiting.set(message.id, owner);
        // A close while ask was queued is a lost route only after that ask succeeds.
        if (socket.destroyed) await gone(message.id, owner);
      }
      return result.passthrough ? { passthrough: true } : result;
    },
    handed: (req) => {
      if (!isUuid(req.id)) throw relayError('INVALID_MESSAGE', 'handed needs a question UUID');
      return inbox.handed(req.id, validateHandle(req.waiter));
    },
    take: (req) => {
      if (!isUuid(req.id)) throw relayError('INVALID_MESSAGE', 'take needs a question UUID');
      return inbox.take(req.id);
    },
    confirm: (req) => {
      if (typeof req.harness !== 'string' || typeof req.callId !== 'string' || req.observed === null || typeof req.observed !== 'object' || Array.isArray(req.observed) || !Object.values(req.observed).every((v) => typeof v === 'string')) throw relayError('INVALID_MESSAGE', 'confirm needs harness, callId and observed');
      return inbox.confirm({ harness: req.harness, callId: req.callId, observed: req.observed });
    },
    answer: (req) => { const m = kind(validateMessage(req.message), 'answer'); return inbox.answer(m.correlationId, m); },
    defer: (req) => { const m = kind(validateMessage(req.message), 'defer'); return inbox.defer(m.correlationId, m); },
    withdraw: (req) => {
      const m = kind(validateMessage(req.message), 'withdrawal');
      if (!['user', 'asker'].includes(m.body.reason)) throw relayError('INVALID_MESSAGE', 'only user or asker may withdraw over the socket');
      return inbox.withdraw(m.correlationId, m);
    },
    notify: (req) => inbox.notify(kind(validateMessage(req.message), 'notice')),
    seen: (req) => {
      if (!isUuid(req.id)) throw relayError('INVALID_MESSAGE', 'seen needs a notice UUID');
      return inbox.seen(req.id);
    },
    list: (req) => inbox.snapshot({ since: req.since, states: req.states }),
    get: async (req) => {
      const entry = await inbox.fetch(req.id);
      return entry ? { entry } : { entry: null, error: { code: 'NOT_FOUND' } };
    },
    'presence.get': () => ({ presence: inbox.presence() }),
    'presence.set': async (req) => ({ presence: await inbox.setPresence(req.mode) }),
    // Replayed entries arrive as pushes before this response; then live changes follow.
    // Ownership is reserved before the queued registration; a socket that closed while it
    // waited is unsubscribed as soon as registration resolves, so no listener outlives it.
    watch: (req, socket) => registerWatch(socket,
      () => inbox.watch(req.since === undefined ? 0 : req.since, (event) => send(socket, event))),
    'agent.submit': (req) => {
      const message = validateMessage(req.message);
      // A notice retry may name no recipient: its replay is decided by the stored sender binding and content alone.
      if (message.kind === 'notice') return inbox.addressed.submit(validateMember(req.actor), req.recipient == null ? null : validateMember(req.recipient), message);
      return inbox.addressed.submit(validateMember(req.actor), validateMember(req.recipient), kind(message, 'question'));
    },
    'agent.get': (req) => inbox.addressed.get(validateMember(req.actor), addressedId(req.id)),
    'agent.status': (req) => inbox.addressed.status(recoverableActor(req.actor), addressedId(req.id)),
    'agent.take': (req) => inbox.addressed.take(recoverableActor(req.actor), addressedId(req.id)),
    'agent.withdraw': (req) => inbox.addressed.withdraw(recoverableActor(req.actor), addressedId(req.id)),
    'agent.receive': (req) => {
      if (req.revision !== null && typeof req.revision !== 'string') throw relayError('INVALID_INPUT', 'receipt needs the pinned revision or null');
      return inbox.addressed.receive(validateMember(req.actor), addressedId(req.id), req.revision);
    },
    'agent.answer': (req) => inbox.addressed.answer(validateMember(req.actor), kind(validateMessage(req.message), 'answer')),
    'agent.list': (req) => inbox.addressed.list(validateMember(req.actor), { since: req.since, states: req.states, kinds: req.kinds }),
    'agent.watch': (req, socket) => registerWatch(socket,
      () => inbox.addressed.watch(validateMember(req.actor), req.since === undefined ? 0 : req.since,
        (event) => { if (event.type === 'entry') send(socket, { type: 'agent.entry', entry: event.entry }, true); },
        () => { socket.destroy(); }, req.kinds)),
    'agent.pending': (req) => ({ pending: inbox.addressed.pendingNotices(validateMember(req.actor), checkNoticeSelector({ boundary: req.boundary })) }),
    'agent.attempt': async (req) => {
      if (!Number.isSafeInteger(req.deadline) || req.deadline <= 0) throw relayError('INVALID_INPUT', 'attempt needs a monotonic deadline');
      const actor = validateMember(req.actor), deadline = req.deadline;
      if (req.includeBroadcasts !== undefined && typeof req.includeBroadcasts !== 'boolean') throw relayError('INVALID_INPUT', 'includeBroadcasts must be boolean');
      const boundary = req.notices === undefined ? null : checkNoticeSelector(req.notices);
      // Mid-turn presents notices only: no question or broadcast is selected or charged an attempt there.
      if (boundary === 'mid-turn') {
        if (req.includeBroadcasts === true) throw relayError('INVALID_INPUT', 'a mid-turn attempt presents notices only');
        return { notices: await inbox.addressed.attemptNotices(actor, boundary, deadline, ADDRESS_BATCH, (rows) => withinReply({ notices: rows })) };
      }
      /** @type {{requests: import('../types.js').AddressedPrompt[], broadcasts?: import('../types.js').BroadcastPrompt[]}} */
      let selected;
      if (req.includeBroadcasts !== true) selected = await inbox.addressed.attempt(actor, deadline);
      else {
        const broadcasts = await inbox.broadcast?.attempt(actor, deadline, 1) ?? [];
        const { requests } = await inbox.addressed.attempt(actor, deadline, ADDRESS_BATCH - broadcasts.length);
        const remaining = ADDRESS_BATCH - broadcasts.length - requests.length;
        if (remaining > 0 && inbox.broadcast) broadcasts.push(...await inbox.broadcast.attempt(actor, deadline, remaining,
          new Set(broadcasts.map(row => row.id))));
        selected = { requests, broadcasts };
      }
      if (boundary === null) return selected;
      // Turn end: questions and broadcasts go first; notices take the places and reply bytes left.
      const used = selected.requests.length + (selected.broadcasts?.length ?? 0);
      return { ...selected, notices: await inbox.addressed.attemptNotices(actor, boundary, deadline, ADDRESS_BATCH - used,
        (rows) => withinReply({ ...selected, notices: rows })) };
    },
  };
  /** @param {ServiceSocket} socket @param {string} line */
  async function handle(socket, line) {
    let req;
    try { req = JSON.parse(line); } catch { return send(socket, { reqId: null, ok: false, error: { code: 'INVALID_REQUEST', message: 'request is not JSON' } }); }
    if (req === null || typeof req !== 'object' || Array.isArray(req)) {
      return send(socket, { reqId: null, ok: false, error: { code: 'INVALID_REQUEST', message: 'request must be a JSON object' } });
    }
    const reqId = req.reqId ?? null, handler = typeof req.op === 'string' && Object.hasOwn(handlers, req.op) ? handlers[req.op] : null;
    if (!handler) return send(socket, { reqId, ok: false, error: { code: 'UNKNOWN_OP', message: `unknown op ${JSON.stringify(req.op)}` } });
    const addressed = req.op.startsWith('agent.');
    const quietOperation = req.op.startsWith('quiet-host.');
    const broadcastOperation = req.op.startsWith('broadcast.');
    if (quietOperation || broadcastOperation) {
      const allowed = quietOperation ? quietFields[req.op] : broadcastFields[req.op];
      if (!allowed || Object.keys(req).some((name) => !allowed.includes(name) && name !== 'reqId' && name !== 'op')) {
        return send(socket, { reqId, ok: false, error: { code: 'INVALID_REQUEST', message: 'unexpected private operation input fields' } });
      }
    }
    const respond = async () => {
      try {
        const { error, ...result } = /** @type {{error?: import("../types.js").Refusal, entry?: import("../types.js").Entry|null} & Record<string, unknown>} */ (await handler(req, socket));
        if (!error) return send(socket, { reqId, ok: true, ...result }, addressed || broadcastOperation);
        const { code, message, ...detail } = error;
        return send(socket, { reqId, ok: false, error: { code, message: message ?? code }, entry: result.entry ?? null, ...detail }, addressed);
      } catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught);
        if (!error.code) report(error);
        return send(socket, { reqId, ok: false, error: { code: error.code ?? 'INTERNAL', message: error.code ? error.message : 'internal error' },
          ...(error.supported ? { supported: error.supported } : {}) });
      }
    };
    // Public operations enter the inbox queue on dispatch (ask also reserves its waiter).
    // An addressed operation can yield for evidence first. Later lines on this socket
    // must wait for that operation before entering either path.
    const run = socket.barrier ? socket.barrier.then(respond) : respond();
    if (addressed || quietOperation || broadcastOperation) {
      socket.barrier = run;
      try { await run; }
      finally { if (socket.barrier === run) delete socket.barrier; }
    } else await run;
  }
  const server = net.createServer((rawSocket) => {
    const socket = /** @type {ServiceSocket} */ (rawSocket);
    socket.waiting = new Map(); sockets.add(socket);
    socket.on('error', () => {}); // always followed by close
    requestLineReader(socket, (line) => {
      if (closing) return;
      const run = handle(socket, line);
      pending.add(run);
      run.finally(() => pending.delete(run));
    });
    socket.on('close', () => {
      sockets.delete(socket); socket.quietWait?.unsubscribe(); socket.unwatch?.(); // a registration still queued cleans up after itself
      if (closing) return;
      for (const [id, owner] of socket.waiting) gone(id, owner);
    });
  });
  try {
    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); }));
    await fs.chmod(socketPath, 0o600);
  } catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught);
    closing = true; unsubscribe();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
  // Waiters recorded before a restart get reattachMs to come back; only a confirmed death withdraws.
  const recheck = setTimeout(() => {
    const run = (async () => {
      const { entries } = await inbox.snapshot({ states: ['pending', 'answered'] });
      for (const e of entries) {
        if (closing) return;
        if (e.kind !== 'question' || !e.route.waiter) continue;
        let latest = waiters.get(e.id);
        // A request queued after the first snapshot must settle before it counts as reattached.
        while (latest && !latest.accepted && !latest.refused) {
          await inbox.snapshot({ since: 0 });
          if (closing) return;
          latest = waiters.get(e.id);
        }
        const owner = acceptedOwner(e.id);
        if (!owner || owner.socket.destroyed) {
          if (processOps.probe(e.route.waiter).status === 'dead') await inbox.askerGone(e.id);
        }
      }
    })().catch(report);
    pending.add(run); run.finally(() => pending.delete(run));
  }, reattachMs);
  recheck.unref();
  return {
    close() {
      return closed ??= (async () => {
        closing = true; clearTimeout(recheck); unsubscribe();
        for (const s of sockets) s.destroy();
        await new Promise((resolve) => server.close(resolve));
        await Promise.allSettled([...pending]);
      })();
    },
  };
}
