import test from 'node:test';
import assert from 'node:assert/strict';
import { INBOX_PROTOCOLS, MESSAGE_SCHEMA, negotiate } from '../../../src/serve/public-inbox/index.js';
import { questionMessage } from '../../fixtures/interaction.js';

test('negotiate chooses the highest supported version', () => {
  for (const protocols of [[1], [2, 1], [1, 7]]) assert.equal(negotiate(protocols), 1, JSON.stringify(protocols));
});

test('malformed protocols are INVALID_REQUEST', () => {
  for (const protocols of [undefined, null, [], ['1'], [0], [1.5], [-1], [2 ** 53], [1, '2'], '1', { 0: 1, length: 1 }]) {
    assert.throws(() => negotiate(protocols), { code: 'INVALID_REQUEST' }, JSON.stringify(protocols));
  }
});

test('an unsupported set is UNSUPPORTED_PROTOCOL with supported', () => {
  assert.throws(() => negotiate([2]), (error) => {
    assert.equal(error.code, 'UNSUPPORTED_PROTOCOL'); assert.deepEqual(error.supported, [1]);
    return true;
  });
});

// One request line holds hundreds of thousands of versions, more than a call can take as arguments.
test('a list as long as a request line allows is still answered', () => {
  const long = Array.from({ length: 500_000 }, () => 2);
  assert.throws(() => negotiate(long), { code: 'UNSUPPORTED_PROTOCOL' });
  assert.equal(negotiate([...long, 1]), 1);
});

test('the protocol list is frozen', () => {
  assert.deepEqual(INBOX_PROTOCOLS, [1]); assert.ok(Object.isFrozen(INBOX_PROTOCOLS));
});

test('the message schema is the one messages carry', () => {
  assert.equal(MESSAGE_SCHEMA, 1); assert.equal(questionMessage().schema, MESSAGE_SCHEMA);
});
