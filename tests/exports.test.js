import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as relay from '../src/index.js';

for (const name of ['withLock', 'validateHandle', 'parsePayload', 'whoami', 'normalizeHookEvent', 'registryEventFor', 'projectEnvelope']) {
  test(`root exports ${name}`, () => assert.equal(typeof relay[name], 'function'));
}

test('root validateHandle round-trips the portable fixture', async () => {
  const corpus = JSON.parse(await readFile(new URL('fixtures/handles.json', import.meta.url), 'utf8'));
  const fixture = corpus.handles[0];
  const handle = relay.validateHandle(fixture.input);
  assert.deepEqual(handle, fixture.expected);
  assert.ok(Object.isFrozen(handle));
});

test('root parsePayload rejects a relative cwd', () => {
  assert.throws(() => relay.parsePayload('{"session_id":"fixture-session","cwd":"relative"}', 'SessionStart'),
    { code: 'INVALID_INPUT' });
});


test('root validateHandle rejects malformed handles and starts as public input errors', () => {
  for (const value of [null, {}, { platform: 'linux', host: 'fixture-host', bootId: null, pid: 42, start: '01' }]) {
    assert.throws(() => relay.validateHandle(value), { code: 'INVALID_INPUT' });
  }
});

test('root notice reply parser and context combiner are the ones dispatch uses', async () => {
  const dispatchFailure = await import('../src/dispatch-failure.js');
  assert.equal(relay.parseNoticeReply, dispatchFailure.parseNoticeReply);
  assert.equal(relay.combineContext, dispatchFailure.combineContext);
  assert.deepEqual(relay.parseNoticeReply('{}'), {});
  assert.deepEqual(relay.parseNoticeReply('{"context":"hi"}'), { context: 'hi' });
  // The guard parser's shape is not a notice reply.
  assert.throws(() => relay.parseNoticeReply('{"decision":"allow"}'), { code: 'INVALID_REPLY' });
  assert.throws(() => relay.parseNoticeReply(JSON.stringify({ context: 'x'.repeat(relay.CONTEXT_LIMIT + 1) })), { code: 'INVALID_REPLY' });
  assert.deepEqual(relay.combineContext(['g'], ['n'.repeat(relay.CONTEXT_LIMIT - 2), 'dropped']).dropped, [1]);
  assert.throws(() => relay.combineContext(['g'.repeat(relay.CONTEXT_LIMIT + 1)], []), { code: 'UNSUPPORTED_REPLY' });
});

test('OpenCode has neither an importable plugin nor event adapters', async () => {
  for (const name of ['adapterFor', 'normalizeEvent', 'normalizeHookEvent']) {
    assert.throws(() => relay[name]('opencode', 'init', '{}', { invokingCwd: '/repo' }), { code: 'UNSUPPORTED_HARNESS' }, name);
  }
  await assert.rejects(import('relay/opencode'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});

test('the inbox client subpath exports exactly its three names', async () => {
  const client = await import('relay/inbox-client');
  assert.deepEqual(Object.keys(client).sort(), ['INBOX_PROTOCOLS', 'connectInbox', 'replyMessage']);
});

test('the message schema is a package export', async () => {
  const schema = JSON.parse(await readFile(new URL(import.meta.resolve('relay/schemas/interaction/message.schema.json')), 'utf8'));
  assert.equal(schema.$id, 'relay:interaction/message/1');
});
