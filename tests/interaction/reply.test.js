import test from 'node:test';
import assert from 'node:assert/strict';
import { replyMessage } from '../../src/interaction/reply.js';
import { createEntry, createNotice } from '../../src/interaction/lifecycle.js';
import { isUuid } from '../../src/interaction/shape.js';
import { questionMessage, noticeMessage, uuid, HANDLE, NOW } from '../fixtures/interaction.js';

const question = () => createEntry(questionMessage({ from: { kind: 'agent', agentId: 'codex:s7' },
  context: { project: 'relay', taskId: 'relay-879d24', cwd: '/w/relay' } }), { handback: true, waiter: HANDLE, now: NOW });
const answerBody = (patch = {}) => ({ answerId: uuid(), outcome: 'answered', artifactRevision: null,
  values: { q1: { type: 'choice', optionIds: ['o2'] } }, ...patch });

test("an answer is built with the entry's parties and context", () => {
  const entry = question(), id = uuid(), body = answerBody();
  assert.deepEqual(replyMessage(entry, 'answer', 'phone', body, { id, now: NOW + 5 }), {
    schema: 1, id, kind: 'answer', correlationId: entry.id, from: { kind: 'user' }, to: { kind: 'agent', agentId: 'codex:s7' },
    createdAt: NOW + 5, context: { project: 'relay', taskId: 'relay-879d24', cwd: '/w/relay' }, body: { ...body, surface: 'phone' } });
});

test('without options each message gets a fresh id and the current time', () => {
  const entry = question(), before = Date.now();
  const [a, b] = [replyMessage(entry, 'defer', 'phone', {}), replyMessage(entry, 'defer', 'phone', {})];
  assert.ok(isUuid(a.id) && isUuid(b.id)); assert.notEqual(a.id, b.id);
  assert.ok(a.createdAt >= before && a.createdAt <= Date.now());
});

test("the guard's surface wins over a body surface", () => {
  for (const claimed of ['desktop', 'unknown']) {
    assert.equal(replyMessage(question(), 'answer', 'phone', { surface: claimed, ...answerBody() }).body.surface, 'phone');
    assert.equal(replyMessage(question(), 'defer', 'phone', { surface: claimed }).body.surface, 'phone');
  }
});

test('an unknown body field is dropped', () => {
  const body = answerBody();
  assert.deepEqual(replyMessage(question(), 'answer', 'phone', { ...body, extra: 1 }).body, { ...body, surface: 'phone' });
  assert.deepEqual(replyMessage(question(), 'defer', 'phone', { extra: 1 }).body, { surface: 'phone' });
});

test('a defer body needs nothing but the surface', () => {
  const message = replyMessage(question(), 'defer', 'cli', {});
  assert.equal(message.kind, 'defer'); assert.deepEqual(message.body, { surface: 'cli' });
});

test('an invalid answer body throws INVALID_MESSAGE', () => {
  for (const patch of [{ answerId: 'not-a-uuid' }, { outcome: 'maybe' }, { values: 'o2' }]) {
    assert.throws(() => replyMessage(question(), 'answer', 'phone', answerBody(patch)), { code: 'INVALID_MESSAGE' }, JSON.stringify(patch));
  }
});

test('an unknown surface argument throws INVALID_MESSAGE', () => {
  assert.throws(() => replyMessage(question(), 'answer', 'watch', answerBody()), { code: 'INVALID_MESSAGE' });
  assert.throws(() => replyMessage(question(), 'defer', 'watch', { surface: 'phone' }), { code: 'INVALID_MESSAGE' });
});

test('a body that is not a plain object throws INVALID_MESSAGE', () => {
  for (const kind of ['answer', 'defer']) for (const body of [null, [], 'body']) {
    assert.throws(() => replyMessage(question(), kind, 'phone', body), { code: 'INVALID_MESSAGE' }, `${kind} ${JSON.stringify(body)}`);
  }
});

test('a notice entry throws NOT_A_QUESTION', () => {
  const notice = createNotice(noticeMessage(), { now: NOW });
  assert.throws(() => replyMessage(notice, 'answer', 'phone', answerBody()), { code: 'NOT_A_QUESTION' });
  assert.throws(() => replyMessage(notice, 'defer', 'phone', {}), { code: 'NOT_A_QUESTION' });
});

test('another kind throws INVALID_INPUT', () => {
  assert.throws(() => replyMessage(question(), 'withdrawal', 'phone', { reason: 'user' }), { code: 'INVALID_INPUT' });
});
