import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { INBOX_PROTOCOLS, connectInbox, replyMessage } from '../../../src/serve/public-inbox/client.js';
import * as inboxIndex from '../../../src/serve/public-inbox/index.js';
import { createProcessOps } from '../../../src/index.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { serveSocket } from '../../../src/serve/socket.js';
import { expectAnswers } from '../../../src/routes/index.js';
import { questionMessage, noticeMessage, HANDLE } from '../../fixtures/interaction.js';
import { tempState } from '../../fixtures/relay-state.js';
import { stubSocket } from '../../fixtures/stub-socket.js';
import { until } from '../../fixtures/wait.js';

const HELLO = { ok: true, protocol: 1, schema: 1, relay: '0.0.0-stub' };
const OPERATIONS = ['list', 'get', 'watch', 'answer', 'defer', 'presence', 'setPresence'];
const afterHello = (respond) => (request) => request.op === 'hello' ? HELLO : respond(request);
const connectionEnded = (stub) => until(() => stub.connections.length === 1 && stub.connections[0].ended, { timeoutMs: 3000, what: 'the stub to see its connection end' });
async function connected(t, env, options = {}) {
  const inbox = await connectInbox({ env, ...options });
  t.after(() => inbox.close());
  return inbox;
}
async function service(t) {
  const { stateDir } = await tempState(t);
  const { inbox } = await openInbox({ stateDir, expectAnswers });
  await inbox.setPresence('away');
  const server = await serveSocket({ inbox, socketPath: join(stateDir, 'serve.sock'), processOps: createProcessOps(), reattachMs: 60000, log: () => {} });
  t.after(() => server.close());
  return { inbox, env: { RELAY_STATE_DIR: stateDir } };
}
async function question(inbox) {
  const createdAt = Date.now(), message = questionMessage({ createdAt, body: { expiresAt: createdAt + 3_600_000 } });
  assert.equal((await inbox.ask(message, { handback: false, waiter: HANDLE })).error, null);
  return message;
}

test('the directory index gives relay the same connectInbox', () => assert.equal(inboxIndex.connectInbox, connectInbox));

test('a service that predates hello is UNSUPPORTED_PROTOCOL', async (t) => {
  const stub = await stubSocket(t, () => ({ ok: false, error: { code: 'UNKNOWN_OP', message: 'unknown op "hello"' } }));
  await assert.rejects(connectInbox({ env: stub.env }), (error) => {
    assert.equal(error.code, 'UNSUPPORTED_PROTOCOL'); assert.equal(Object.hasOwn(error, 'supported'), false);
    return true;
  });
  assert.deepEqual(stub.requests.map(({ op, protocols }) => ({ op, protocols })), [{ op: 'hello', protocols: [1] }]);
  await connectionEnded(stub);
});

test('a refused hello carries supported and closes the socket', async (t) => {
  const stub = await stubSocket(t, () => ({ ok: false, error: { code: 'UNSUPPORTED_PROTOCOL', message: 'relay supports inbox protocol 3' }, supported: [3] }));
  await assert.rejects(connectInbox({ env: stub.env }), (error) => {
    assert.equal(error.code, 'UNSUPPORTED_PROTOCOL'); assert.deepEqual(error.supported, [3]);
    return true;
  });
  await connectionEnded(stub);
});

for (const [name, reply] of Object.entries({
  'a protocol outside the requested set': { ...HELLO, protocol: 2 },
  'a missing schema': { ok: true, protocol: 1, relay: '1.0.0' },
  'a non-string relay': { ...HELLO, relay: 16 },
  'a line that is not JSON': 'not json\n',
  'a supported that is not a list of versions': { ok: false, error: { code: 'UNSUPPORTED_PROTOCOL', message: 'no' }, supported: '3' },
  'an error hello does not define': { ok: false, error: { code: 'INTERNAL', message: 'internal error' } },
})) {
  test(`a malformed hello reply is INVALID_REPLY: ${name}`, async (t) => {
    const stub = await stubSocket(t, () => reply);
    await assert.rejects(connectInbox({ env: stub.env }), { code: 'INVALID_REPLY' });
    await connectionEnded(stub);
  });
}

// relay serve ends its side when a client ends its own. A peer that does not must still see the client gone.
test('a failed negotiation closes the socket without the service ending its side', async (t) => {
  const refusedHello = { ok: false, error: { code: 'UNSUPPORTED_PROTOCOL', message: 'relay supports inbox protocol 3' }, supported: [3] };
  for (const [code, reply] of [['UNSUPPORTED_PROTOCOL', refusedHello], ['INVALID_REPLY', { ...HELLO, protocol: 2 }]]) {
    const stub = await stubSocket(t, () => reply, { keepsOpen: true });
    await assert.rejects(connectInbox({ env: stub.env }), { code });
    await connectionEnded(stub);
  }
});

test('an abort during negotiation rejects and closes the socket', async (t) => {
  const abort = new AbortController();
  const stub = await stubSocket(t, () => { abort.abort(); return null; });
  await assert.rejects(connectInbox({ env: stub.env, signal: abort.signal }), { code: 'SERVE_UNAVAILABLE' });
  await connectionEnded(stub);
});

test('an already-aborted signal rejects without opening a connection', async (t) => {
  const stub = await stubSocket(t, () => HELLO);
  await assert.rejects(connectInbox({ env: stub.env, signal: AbortSignal.abort() }), { code: 'SERVE_UNAVAILABLE' });
  // The stub accepts in order, so this connection being its first shows that none came before it.
  await connected(t, stub.env);
  assert.deepEqual([stub.connections.length, stub.requests.length], [1, 1]);
});

test('an abort after negotiation closes the connection', async (t) => {
  const stub = await stubSocket(t, () => HELLO), abort = new AbortController();
  const inbox = await connected(t, stub.env, { signal: abort.signal });
  abort.abort();
  await inbox.closed;
  await connectionEnded(stub);
});

test('a fault reply resolves as a failure without an entry key', async (t) => {
  const codes = ['STORE_FAILED', 'INTERNAL'];
  const stub = await stubSocket(t, afterHello(() => ({ ok: false, error: { code: codes.shift(), message: 'fault' } })));
  const inbox = await connected(t, stub.env);
  for (const code of [...codes]) {
    const reply = await inbox.get('an-id');
    assert.deepEqual([reply.ok, reply.error, 'entry' in reply], [false, { code, message: 'fault' }, false]);
  }
});

test('a connection closed with a request outstanding rejects SERVE_UNAVAILABLE', async (t) => {
  const stub = await stubSocket(t, afterHello(() => { stub.close(); return null; }));
  const inbox = await connected(t, stub.env);
  await assert.rejects(inbox.answer({}), { code: 'SERVE_UNAVAILABLE' });
  await inbox.closed;
  await assert.rejects(inbox.presence(), { code: 'SERVE_UNAVAILABLE' });
});

test('unknown push types are ignored by watch', async (t) => {
  const pushes = [{ type: 'novel', entry: { id: 'n' } }, { type: 'entry', entry: { id: 'e' } }, { type: 'state', entry: { id: 's' } },
    { type: 'presence', presence: { mode: 'away', updatedAt: 1 } }];
  const stub = await stubSocket(t, afterHello(({ reqId }) => [...pushes, { reqId, ok: true, seq: 4 }].map((line) => `${JSON.stringify(line)}\n`).join('')));
  const inbox = await connected(t, stub.env), events = [];
  assert.equal((await inbox.watch(0, (event) => events.push(event))).seq, 4);
  assert.deepEqual(events, [pushes[1], pushes[3]]);
});

test('only the established watch hears events when others are refused', async (t) => {
  const refused = { ok: false, error: { code: 'INVALID_REQUEST', message: 'this connection already watches' } };
  const event = (id) => ({ type: 'entry', entry: { id } }), replies = [
    [null, { ok: false, error: { code: 'INVALID_INPUT', message: 'since' } }],
    [event('replay'), { ok: true, seq: 1 }],
    [event('live'), refused],
    [event('later'), { ok: true, presence: { mode: 'here', updatedAt: 0 } }],
  ];
  const stub = await stubSocket(t, afterHello(({ reqId }) => {
    const [push, reply] = replies.shift();
    return `${push ? `${JSON.stringify(push)}\n` : ''}${JSON.stringify({ reqId, ...reply })}\n`;
  }));
  const inbox = await connected(t, stub.env), heard = { failed: [], first: [], second: [] };
  const into = (name) => ({ entry }) => heard[name].push(entry.id);
  assert.equal((await inbox.watch(-1, into('failed'))).error.code, 'INVALID_INPUT');
  assert.equal((await inbox.watch(0, into('first'))).ok, true);
  assert.equal((await inbox.watch(0, into('second'))).error.code, 'INVALID_REQUEST');
  await inbox.presence();
  assert.deepEqual(heard, { failed: [], first: ['replay', 'live', 'later'], second: [] });
});

// Whether a watch listens depends on how the one before it ended, so one issued early waits for that.
test('a watch issued while another is in flight waits for it, and only an established watch hears events', async (t) => {
  const refused = { ok: false, error: { code: 'INVALID_REQUEST', message: 'this connection already watches' } };
  const invalid = { ok: false, error: { code: 'INVALID_INPUT', message: 'since' } }, presence = { ok: true, presence: { mode: 'here', updatedAt: 0 } };
  const event = (id) => ({ type: 'entry', entry: { id } });
  // [the cursor of each watch, the stub's push and reply per request in order, what each watch's listener hears]
  for (const [name, cursors, replies, expected] of [
    ['behind an established watch', [0, 0], [[event('replay'), { ok: true, seq: 1 }], [event('live'), refused], [event('later'), presence]], [['replay', 'live', 'later'], []]],
    ['behind a refused watch', [-1, 0], [[null, invalid], [event('replay'), { ok: true, seq: 1 }], [event('later'), presence]], [[], ['replay', 'later']]],
  ]) {
    const outcomes = replies.slice(0, 2).map(([, reply]) => reply.ok);
    const stub = await stubSocket(t, afterHello(({ reqId }) => {
      const [push, reply] = replies.shift();
      return `${push ? `${JSON.stringify(push)}\n` : ''}${JSON.stringify({ reqId, ...reply })}\n`;
    }));
    const inbox = await connected(t, stub.env), heard = [[], []];
    const watches = await Promise.all(cursors.map((since, i) => inbox.watch(since, ({ entry }) => heard[i].push(entry.id))));
    await inbox.presence();
    assert.deepEqual([watches.map((reply) => reply.ok), heard], [outcomes, expected], name);
    assert.deepEqual(stub.requests.map(({ op, since }) => [op, since]), [['hello', undefined], ['watch', cursors[0]], ['watch', cursors[1]], ['presence.get', undefined]], name);
  }
});

// A caller that subscribes and then reads must not have the read reach the service first: a presence change
// between the two would be in neither the snapshot nor a push.
test('a watch with none in flight is sent when it is called', async (t) => {
  const refused = { ok: false, error: { code: 'INVALID_INPUT', message: 'since' } };
  const stub = await stubSocket(t, afterHello(({ op, since }) => op === 'watch' && since === -1 ? refused : { ok: true }));
  const sent = () => stub.requests.splice(0).map(({ op }) => op);
  const first = await connected(t, stub.env);
  await Promise.all([first.watch(0, () => {}), first.list(), first.presence()]);
  assert.deepEqual(sent(), ['hello', 'watch', 'list', 'presence.get'], 'the first watch');

  const retried = await connected(t, stub.env);
  assert.equal((await retried.watch(-1, () => {})).ok, false);
  await Promise.all([retried.watch(0, () => {}), retried.presence()]);
  assert.deepEqual(sent(), ['hello', 'watch', 'watch', 'presence.get'], 'a watch right after a refused one');

  const queued = await connected(t, stub.env);
  await Promise.all([queued.watch(-1, () => {}), queued.watch(-1, () => {})]);
  await Promise.all([queued.watch(0, () => {}), queued.presence()]);
  assert.deepEqual(sent(), ['hello', 'watch', 'watch', 'watch', 'presence.get'], 'a watch right after a queued one');
});

test('an unavailable service leaves the state directory absent', async (t) => {
  const { stateDir } = await tempState(t), absent = join(stateDir, 'absent');
  await assert.rejects(connectInbox({ env: { RELAY_STATE_DIR: absent } }), { code: 'SERVE_UNAVAILABLE' });
  await assert.rejects(access(absent), { code: 'ENOENT' });
});

test('a relative state directory is INVALID_INPUT', async () => {
  await assert.rejects(connectInbox({ env: { RELAY_STATE_DIR: 'relative/state' } }), { code: 'INVALID_INPUT' });
});

test('protocols must be a non-empty subset of INBOX_PROTOCOLS', async (t) => {
  assert.deepEqual(INBOX_PROTOCOLS, [1]);
  const stub = await stubSocket(t, () => HELLO);
  for (const protocols of [[], [2], [1, 2], ['1'], 1]) {
    await assert.rejects(connectInbox({ env: stub.env, protocols }), { code: 'INVALID_INPUT' }, JSON.stringify(protocols));
  }
  // The stub accepts in order, so this connection being its first shows that none came before it.
  await connected(t, stub.env);
  assert.deepEqual([stub.connections.length, stub.requests.length], [1, 1]);
});

test('an over-long socket path is INVALID_CONFIG', async () => {
  await assert.rejects(connectInbox({ env: { RELAY_STATE_DIR: `/${'x'.repeat(120)}` } }), { code: 'INVALID_CONFIG' });
});

test('connectInbox negotiates and exposes the seven operations', async (t) => {
  const { inbox, env } = await service(t), asked = await question(inbox), other = await question(inbox);
  const { version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  const phone = await connected(t, env);
  assert.deepEqual([phone.protocol, phone.schema, phone.relay], [1, 1, version]);
  assert.deepEqual(Object.keys(phone).sort(), ['protocol', 'schema', 'relay', ...OPERATIONS, 'closed', 'close'].sort());

  const listed = await phone.list();
  assert.deepEqual([listed.ok, listed.entries.map((e) => e.id)], [true, [asked.id, other.id]]);
  assert.deepEqual((await phone.list({ states: ['answered'] })).entries, []);
  const { entry } = await phone.get(asked.id);
  assert.deepEqual([entry.id, entry.state], [asked.id, 'pending']);
  const answer = replyMessage(entry, 'answer', 'phone', { answerId: '00000000-0000-4000-8000-000000000001', outcome: 'answered', artifactRevision: null,
    values: { q1: { type: 'choice', optionIds: ['o1'] } } });
  const answered = await phone.answer(answer);
  assert.deepEqual([answered.ok, answered.entry?.state, answered.entry?.answer?.id], [true, 'answered', answer.id], JSON.stringify(answered.error));
  const deferred = await phone.defer(replyMessage((await phone.get(other.id)).entry, 'defer', 'phone', {}));
  assert.deepEqual([deferred.ok, deferred.entry?.presentation], [true, 'desktop'], JSON.stringify(deferred.error));
  assert.equal((await phone.presence()).presence.mode, 'away');
  assert.equal((await phone.setPresence('here')).presence.mode, 'here');
  assert.equal(inbox.presence().mode, 'here');
  // The cursor reaches the service: only what changed after it comes back.
  const { seq } = await phone.list();
  assert.deepEqual((await phone.list({ since: seq, states: ['answered'] })).entries.map((e) => e.id), [asked.id]);

  phone.close();
  await phone.closed;
});

test('watch delivers the replay before it resolves and a second watch is INVALID_REQUEST', async (t) => {
  const { inbox, env } = await service(t), asked = await question(inbox);
  const phone = await connected(t, env), events = [];
  const first = await phone.watch(0, (event) => events.push(event));
  assert.equal(first.ok, true);
  assert.deepEqual(events.map((e) => [e.type, e.entry?.id]), [['entry', asked.id]]);
  const second = await phone.watch(0, () => assert.fail('a refused watch hears nothing'));
  assert.deepEqual([second.ok, second.error.code, 'entry' in second], [false, 'INVALID_REQUEST', false]);
  const notice = noticeMessage();
  await inbox.notify(notice);
  await phone.setPresence('here');
  assert.deepEqual(events.slice(1).map((e) => [e.type, e.entry?.id ?? e.presence.mode]), [['entry', notice.id], ['presence', 'here']]);

  const later = await connected(t, env), resumed = [];
  assert.equal((await later.watch(first.seq, (event) => resumed.push(event.entry.id))).ok, true);
  assert.deepEqual(resumed, [notice.id]);
});

test('a caller-pinned protocols negotiates within the pin', async (t) => {
  const { env } = await service(t);
  assert.equal((await connected(t, env, { protocols: [1] })).protocol, 1);
  const stub = await stubSocket(t, () => HELLO);
  await connected(t, stub.env, { protocols: Object.freeze([1]) });
  assert.deepEqual(stub.requests[0].protocols, [1]);
});
