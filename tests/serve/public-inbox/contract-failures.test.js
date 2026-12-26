// The failure half of the public inbox contract (docs/questions.md, "Public inbox protocol": error classes,
// unknown outcomes and the request-line caps), proven at relay/inbox-client against a real service. A stub
// socket scripts the one reply a real service cannot be made to deliver, and built-in HTTP runs beside the
// socket where the contract says an adapter must answer as it does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { replyMessage } from 'relay/inbox-client';
import { inboxPaths } from '../../../src/interaction/store.js';
import { LINE_LIMIT } from '../../../src/serve/lines.js';
import { answerTo, askDetached, askHandback, assertRefused, connect, deferOf, internal, lasting } from '../../fixtures/inbox-scene.js';
import { noticeMessage, questionMessage, uuid, withdrawalMessage } from '../../fixtures/interaction.js';
import { startServe } from '../../fixtures/serve-instance.js';
import { stubSocket } from '../../fixtures/stub-socket.js';

const NOTICE = { title: 'Build done', text: 'All green.', level: 'info' };
const answerBody = (patch = {}) => ({ answerId: uuid(), outcome: 'answered', artifactRevision: null, values: { q1: { type: 'choice', optionIds: ['o2'] } }, ...patch });
async function notify(client, message = noticeMessage(lasting(NOTICE))) {
  const reply = await client.request('notify', { message });
  assert.equal(reply.entry?.state, 'active', JSON.stringify(reply));
  return reply.entry;
}

// A bare connection, for the lines relay's clients do not write. next() is the service's next line, or null
// once the service has closed the connection instead.
async function bare(t, { ready }) {
  const socket = net.connect(ready.socketPath), lines = [];
  let buffer = '', open = true, wake = () => {};
  t.after(() => socket.destroy());
  socket.on('error', () => {}); // always followed by close
  socket.setEncoding('utf8').on('data', (chunk) => { const parts = (buffer + chunk).split('\n'); buffer = parts.pop(); lines.push(...parts); wake(); });
  socket.on('close', () => { open = false; wake(); });
  await once(socket, 'connect');
  return {
    write: (line) => socket.write(`${line}\n`),
    async next() {
      while (lines.length === 0 && open) await new Promise((resolve) => { wake = resolve; });
      return lines.length ? JSON.parse(lines.shift()) : null;
    },
  };
}

// relay serve with built-in HTTP beside its socket. RELAY_HTTP_PORT refuses 0, so a free loopback port is found first.
async function startWithHttp(t) {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const service = await startServe(t, { env: { RELAY_HTTP_PORT: String(port) } });
  assert.equal(service.ready.httpPort, port);
  return service;
}
// One request to built-in HTTP as the desktop browser makes it: from loopback, so the guard's surface is desktop.
function post({ ready: { httpPort: port } }, path, body) {
  const headers = { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' };
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', path, agent: false, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('end', () => resolve({ status: response.statusCode, json: JSON.parse(text) }));
    });
    request.on('error', reject).end(JSON.stringify(body));
  });
}

// node:fs/promises until told otherwise: failNext arms one failure, delivered to the next call whose operation
// and paths satisfy match, and `fired` counts the failures delivered.
function failingIo() {
  let armed = null, fired = 0;
  const io = Object.fromEntries(Object.entries(fs).map(([operation, real]) => [operation, typeof real !== 'function' ? real : (...args) => {
    if (!armed?.(operation, ...args)) return real(...args);
    armed = null; fired++;
    return Promise.reject(Object.assign(new Error(`EIO: injected failure, ${operation}`), { code: 'EIO' }));
  }]));
  return { io, failNext(match) { armed = match; }, get fired() { return fired; } };
}
// What a consumer may conclude from how a write settled, by the error classes. A closed connection and a fault
// reply both leave the outcome unknown, and protocol 1 promises neither over the other: the service usually
// stops before its STORE_FAILED reply is written.
async function settlement(write) {
  let reply;
  try { reply = await write; } catch (error) { return error.code === 'SERVE_UNAVAILABLE' ? 'unknown' : `rejected with ${error.code}`; }
  if (reply.ok) return 'saved';
  if (Object.hasOwn(reply, 'entry')) return `refused with ${reply.error.code}`;
  return reply.error.code === 'STORE_FAILED' ? 'unknown' : `failed with ${reply.error.code}`;
}
// How the service ended: the code it failed with, 'clean' for an ordinary stop, or 'running' when it has not
// stopped by itself.
async function ending({ done }) {
  const patience = new AbortController();
  try { return await Promise.race([done.then(() => 'clean', (error) => error.code ?? String(error)), sleep(10_000, 'running', { signal: patience.signal })]); }
  finally { patience.abort(); }
}
// A write the armed fault interrupts. Without the counter and the exit, a fault that never fired would leave the
// rest of the row passing on an ordinary write. Returns a client of the service restarted on its working store.
async function interrupted(t, service, fault, op, write) {
  const settled = await settlement(write);
  assert.deepEqual({ op, fired: fault.fired, settled, ended: await ending(service) }, { op, fired: 1, settled: 'unknown', ended: 'STORE_FAILED' });
  return connect(t, await service.restart());
}

test('refusals carry an entry key', async (t) => {
  const service = await startServe(t), phone = await connect(t, service), hook = await internal(t, service);
  await phone.setPresence('away'); // the inbox takes a hook's question only then
  // The builder takes nothing but a question, so a reply to a missing entry or a notice is built from a question under that id.
  const pending = await askDetached(hook), absent = { ...pending, id: uuid() }, notice = { ...pending, id: (await notify(hook)).id };
  const answered = await askDetached(hook), winner = answerTo(answered);
  assert.equal((await phone.answer(winner)).entry?.state, 'answered');
  const withdrawn = await askDetached(hook);
  assert.equal((await hook.request('withdraw', { message: withdrawalMessage(withdrawn.question) })).entry?.state, 'withdrawn');
  const past = Date.now() - 60_000, late = questionMessage({ createdAt: past, body: { native: null, expiresAt: past + 1 } });
  const { entry: expired } = await hook.request('ask', { message: late, waiter: null, handback: false });
  assert.equal(expired?.state, 'expired');
  const released = await askHandback(hook);
  assert.equal((await phone.defer(deferOf(released))).entry?.state, 'released');
  const authorization = await askDetached(hook, { class: 'authorization' });
  const review = await askDetached(hook, { class: 'artifact-review', artifact: { ref: 'doc:design', revision: 'r2' } });

  // Every refusal the protocol lists: [operation, code, the entry it is about, the message sent, what else the refusal carries].
  const refusals = [
    ['get', 'NOT_FOUND', absent],
    ['answer', 'NOT_FOUND', absent, answerTo(absent)],
    ['answer', 'NOT_A_QUESTION', notice, answerTo(notice)],
    ['answer', 'ALREADY_ANSWERED', answered, answerTo(answered), { answer: winner }],
    ['answer', 'WITHDRAWN', withdrawn, answerTo(withdrawn)],
    ['answer', 'EXPIRED', expired, answerTo(expired)],
    ['answer', 'RELEASED', released, answerTo(released)],
    ['answer', 'INVALID_ANSWER', pending, answerTo(pending, { values: { q1: { type: 'choice', optionIds: ['o9'] } } })],
    ['answer', 'LOCAL_ONLY', authorization, answerTo(authorization)],
    ['answer', 'STALE', review, answerTo(review, { artifactRevision: 'r1' }), { revision: 'r2' }],
    ['answer', 'ID_CONFLICT', pending, { ...answerTo(pending), id: pending.id }],
    ['defer', 'NOT_FOUND', absent, deferOf(absent)],
    ['defer', 'NOT_A_QUESTION', notice, deferOf(notice)],
    ['defer', 'ALREADY_ANSWERED', answered, deferOf(answered), { answer: winner }],
    ['defer', 'WITHDRAWN', withdrawn, deferOf(withdrawn)],
    ['defer', 'EXPIRED', expired, deferOf(expired)],
    ['defer', 'RELEASED', released, deferOf(released)],
    ['defer', 'ID_CONFLICT', pending, { ...deferOf(pending), id: pending.id }],
  ];
  for (const [op, code, { id }, message, detail] of refusals) {
    const reply = await (op === 'get' ? phone.get(id) : phone[op](message)), { entry } = await phone.get(id);
    assert.deepEqual([reply.ok, Object.hasOwn(reply, 'entry')], [false, true], `${op} ${code}: ${JSON.stringify(reply)}`);
    assertRefused(reply, code, entry, detail);
  }
});

test('request errors carry no entry key', async (t) => {
  const service = await startServe(t), phone = await connect(t, service), wire = await bare(t, service);
  const asked = await askDetached(await internal(t, service)), { presence } = await phone.presence();
  const raw = (line) => { wire.write(line); return wire.next(); };
  assert.equal((await phone.watch(0, () => {})).ok, true);

  const errors = [
    ['INVALID_REQUEST', 'a line that is not JSON', await raw('{')],
    ['INVALID_REQUEST', 'a line that is not an object', await raw('[]')],
    ['INVALID_REQUEST', 'a malformed hello', await raw(JSON.stringify({ reqId: 1, op: 'hello', protocols: [] }))],
    ['INVALID_REQUEST', 'a second watch', await phone.watch(0, () => {})],
    ['UNKNOWN_OP', 'an operation the service does not have', await raw(JSON.stringify({ reqId: 2, op: 'approve' }))],
    ['UNSUPPORTED_PROTOCOL', 'a hello for another version', await raw(JSON.stringify({ reqId: 3, op: 'hello', protocols: [2] })), { supported: [1] }],
    ['INVALID_MESSAGE', 'an answer carrying a defer message', await phone.answer(deferOf(asked))],
    ['INVALID_MESSAGE', 'a defer whose message fails validation', await phone.defer({ ...deferOf(asked), body: {} })],
    ['INVALID_INPUT', 'a negative since', await phone.list({ since: -1 })],
    ['INVALID_INPUT', 'states that is not an array', await phone.list({ states: 'pending' })],
    ['INVALID_INPUT', 'an unknown mode', await phone.setPresence('elsewhere')],
  ];
  for (const [code, what, reply, detail = {}] of errors) {
    const { reqId, error, ...rest } = reply;
    assert.equal(error?.code, code, `${what}: ${JSON.stringify(reply)}`);
    assert.deepEqual(rest, { ok: false, ...detail }, `${what}: ${JSON.stringify(reply)}`);
  }
  assert.deepEqual([(await phone.get(asked.id)).entry, (await phone.presence()).presence], [asked, presence], 'the refused requests changed nothing');
});

test('a fault reply is a failure without an entry key', async (t) => {
  const question = questionMessage(lasting()), entry = { kind: 'question', id: question.id, question };
  for (const code of ['STORE_FAILED', 'INTERNAL']) {
    const fault = { ok: false, error: { code, message: `${code}, as scripted` } };
    const stub = await stubSocket(t, (request) => request.op === 'hello' ? { ok: true, protocol: 1, schema: 1, relay: '0.0.0' } : fault);
    const phone = await connect(t, stub);
    // The client hands the reply over as it came: resolved, for the caller to classify by its shape.
    const replies = { list: await phone.list(), get: await phone.get(entry.id), watch: await phone.watch(0, () => {}),
      answer: await phone.answer(answerTo(entry)), defer: await phone.defer(deferOf(entry)),
      'presence.get': await phone.presence(), 'presence.set': await phone.setPresence('away') };
    assert.deepEqual(stub.requests.map((request) => request.op), ['hello', ...Object.keys(replies)]);
    for (const [op, { reqId, ...reply }] of Object.entries(replies)) assert.deepEqual(reply, fault, `${op}: ${code}`);
  }
});

test('a failed write before publication leaves the entry unchanged', async (t) => {
  for (const op of ['answer', 'defer', 'presence.set']) {
    const fault = failingIo(), service = await startServe(t, { io: fault.io }), phone = await connect(t, service);
    const stateDir = service.env.RELAY_STATE_DIR, asked = await askDetached(await internal(t, service));
    const { presence } = await phone.setPresence('away'), answerId = uuid();
    // Each call builds its message again, as a consumer retrying does: a new message id, the same answerId.
    const write = { answer: (to) => to.answer(answerTo(asked, { answerId })), defer: (to) => to.defer(deferOf(asked)), 'presence.set': (to) => to.setPresence('here') }[op];
    const published = op === 'presence.set' ? join(stateDir, 'presence.json') : join(inboxPaths(stateDir).entriesDir, `${asked.id}.json`);

    fault.failNext((operation, from, to) => operation === 'rename' && to === published);
    const restarted = await interrupted(t, service, fault, op, write(phone));
    assert.deepEqual([(await restarted.get(asked.id)).entry, (await restarted.presence()).presence], [asked, presence], `${op}: nothing was saved`);

    const retried = await write(restarted), { entry } = await restarted.get(asked.id);
    assert.equal(retried.ok, true, `${op}: ${JSON.stringify(retried)}`);
    assert.deepEqual([entry.state, entry.presentation, entry.messages.map((row) => row.message.kind), (await restarted.presence()).presence.mode], {
      answer: ['answered', 'inbox', ['answer'], 'away'], defer: ['pending', 'desktop', ['defer'], 'away'], 'presence.set': ['pending', 'inbox', [], 'here'],
    }[op], `${op}: the retry is the one write saved`);
    if (op === 'answer') assert.deepEqual([retried.entry, entry.answer.body.answerId], [entry, answerId]);
  }
});

test('a failed directory sync after publication keeps the answer', async (t) => {
  const fault = failingIo(), service = await startServe(t, { io: fault.io }), phone = await connect(t, service);
  const { entriesDir } = inboxPaths(service.env.RELAY_STATE_DIR), asked = await askDetached(await internal(t, service));
  const first = answerTo(asked);

  // The entry file is renamed into place before its directory is opened to be synced.
  fault.failNext((operation, path) => operation === 'open' && path === entriesDir);
  const restarted = await interrupted(t, service, fault, 'answer', phone.answer(first));
  const { entry: saved } = await restarted.get(asked.id);
  assert.deepEqual([saved.state, saved.answer], ['answered', first], 'the write the caller never heard about was saved');

  const again = answerTo(asked, { answerId: first.body.answerId });
  assert.notEqual(again.id, first.id);
  const retried = await restarted.answer(again);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.deepEqual(retried.entry, saved);
  assert.deepEqual((await restarted.get(asked.id)).entry.messages.map((row) => row.message), [first]);
});

test('a reply to a near-cap question: the reply cap carries its answer, and an ask line over the request cap still closes the connection', async (t) => {
  const service = await startServe(t), phone = await connect(t, service), wire = await bare(t, service);
  const items = ['q1', 'q2', 'q3', 'q4'].map((id) => ({ id, header: 'Notes', prompt: 'Anything to add?', type: 'text', options: [], recommended: null, allowOther: false, maxLength: null }));
  // A request line as relay's clients frame it, less the digits of a longer reqId.
  const framed = (op, fields) => JSON.stringify({ ...fields, reqId: 1, op }), bytes = (line) => Buffer.byteLength(line);
  // A detached ask whose line is exactly `size` bytes. context.project has no limit of its own, and a reply copies it.
  const askLine = (size) => {
    const message = questionMessage({ ...lasting({ native: null, items }), context: { project: '', taskId: null, cwd: '/w' } });
    const line = () => framed('ask', { message, waiter: null, handback: false });
    message.context.project = 'p'.repeat(size - bytes(line()));
    return { id: message.id, line: line() };
  };
  const admitted = async () => {
    const { line } = askLine(LINE_LIMIT);
    wire.write(line);
    const reply = await wire.next();
    assert.deepEqual([bytes(line), reply?.ok, reply?.entry?.state], [LINE_LIMIT, true, 'pending'], 'an ask line on the cap is admitted');
    return reply.entry;
  };
  const toAnswer = await admitted(), toDefer = await admitted();

  // The longest values the validator takes: every item at its 2,000 characters, each of them six bytes on the line.
  const values = Object.fromEntries(items.map(({ id }) => [id, { type: 'text', text: '\u0001'.repeat(2000) }]));
  const answer = answerTo(toAnswer, { values }), size = bytes(framed('answer', { message: answer }));
  assert.ok(size > LINE_LIMIT, `the answer line is ${size} bytes, so it needs the reply cap`);
  const answered = await phone.answer(answer);
  assert.deepEqual([answered.ok, answered.entry?.state, isDeepStrictEqual(answered.entry?.answer, answer)], [true, 'answered', true]);
  const deferred = await phone.defer(deferOf(toDefer));
  assert.deepEqual([deferred.ok, deferred.entry?.state, deferred.entry?.presentation], [true, 'pending', 'desktop']);

  const over = askLine(LINE_LIMIT + 1);
  wire.write(over.line);
  const reply = await wire.next();
  assert.deepEqual([bytes(over.line), reply === null ? 'closed' : `replied ok: ${reply.ok}`], [LINE_LIMIT + 1, 'closed'], 'one byte over the cap closes the connection without a reply');
  assertRefused(await phone.get(over.id), 'NOT_FOUND', null);
});

test('a malformed body: replyMessage throws INVALID_MESSAGE where built-in HTTP answers 400', async (t) => {
  const service = await startWithHttp(t), phone = await connect(t, service), asked = await askDetached(await internal(t, service));
  for (const patch of [{ answerId: 'not-a-uuid' }, { outcome: 'maybe' }, { values: 'o2' }]) {
    const body = answerBody(patch);
    assert.throws(() => replyMessage(asked, 'answer', 'phone', body), { code: 'INVALID_MESSAGE' }, JSON.stringify(patch));
    const { status, json } = await post(service, `/v1/inbox/${asked.id}/answer`, body);
    assert.deepEqual([status, json.error?.code], [400, 'INVALID_MESSAGE'], JSON.stringify(patch));
  }
  // Built-in HTTP refuses a body that is not an object as it reads it, before any message is built.
  for (const kind of ['answer', 'defer']) for (const body of [null, [], 'body']) {
    assert.throws(() => replyMessage(asked, kind, 'phone', body), { code: 'INVALID_MESSAGE' }, `${kind} ${JSON.stringify(body)}`);
    const { status, json } = await post(service, `/v1/inbox/${asked.id}/${kind}`, body);
    assert.deepEqual([status, json.error?.code], [400, 'INVALID_INPUT'], `${kind} ${JSON.stringify(body)}`);
  }
  assert.deepEqual((await phone.get(asked.id)).entry, asked, 'no malformed body reached the inbox');
});

test('an unknown field: the builder drops it and the saved message does not carry it, nor a surface the body claims', async (t) => {
  const service = await startWithHttp(t), phone = await connect(t, service), hook = await internal(t, service);
  const saved = (kind, { entry }) => (kind === 'answer' ? entry.answer : entry.messages.at(-1).message).body;
  // Neither body is malformed: a field the schema does not know is dropped, and the surface is never the body's to say.
  for (const [kind, sent] of [['answer', answerBody({ extra: 1 })], ['answer', answerBody({ surface: 'unknown' })], ['defer', { extra: 1 }], ['defer', { surface: 'unknown' }]]) {
    const { extra, surface, ...kept } = sent, what = `${kind} ${JSON.stringify(sent)}`;
    const [bySocket, byHttp] = [await askDetached(hook), await askDetached(hook)];

    const message = replyMessage(bySocket, kind, 'phone', sent);
    assert.deepEqual(message.body, { ...kept, surface: 'phone' }, what);
    assert.equal((await phone[kind](message)).ok, true, what);
    assert.deepEqual(saved(kind, await phone.get(bySocket.id)), { ...kept, surface: 'phone' }, what);

    const { status, json } = await post(service, `/v1/inbox/${byHttp.id}/${kind}`, sent);
    assert.deepEqual([status, saved(kind, json), saved(kind, await phone.get(byHttp.id))], [200, { ...kept, surface: 'desktop' }, { ...kept, surface: 'desktop' }], what);
  }
});

test('an answer or defer on a notice id: NOT_A_QUESTION from the socket and the builder, 404 NOT_FOUND from built-in HTTP', async (t) => {
  const service = await startWithHttp(t), phone = await connect(t, service), hook = await internal(t, service);
  const question = await askDetached(hook), notice = await notify(hook);
  for (const [kind, body] of [['answer', answerBody()], ['defer', {}]]) {
    assert.throws(() => replyMessage(notice, kind, 'phone', body), { code: 'NOT_A_QUESTION' }, kind);
    // The builder refuses a notice, so a message aimed at one takes an entry that passes for a question.
    assertRefused(await phone[kind](replyMessage({ ...question, id: notice.id }, kind, 'phone', body)), 'NOT_A_QUESTION', notice);
    const { status, json } = await post(service, `/v1/inbox/${notice.id}/${kind}`, body);
    assert.deepEqual([status, json.error?.code], [404, 'NOT_FOUND'], kind);
  }
  assert.deepEqual((await phone.get(notice.id)).entry, notice, 'the notice is as it was posted');
});
