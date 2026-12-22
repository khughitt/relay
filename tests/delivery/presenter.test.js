import test from 'node:test';
import assert from 'node:assert/strict';
import { presenterRoute } from '../../src/delivery/index.js';
import { HANDLE } from '../fixtures/interaction.js';

const actor = { agentId: 'claude-code:sess', process: HANDLE };
const valid = (value) => ({ status: 'valid', value });
const event = (patch = {}) => ({ harness: 'claude-code', nativeEvent: 'PreToolUse', kind: 'before-tool',
  identity: valid({ agentId: actor.agentId, sessionId: 'sess' }), facts: {}, ...patch });

test('a presenter route matches the event and its eligibility, never a retry', () => {
  assert.equal(presenterRoute(event())?.boundary, 'mid-turn');
  assert.equal(presenterRoute(event({ harness: 'codex' }))?.boundary, 'mid-turn');
  assert.equal(presenterRoute(event({ nativeEvent: 'Stop', kind: 'turn-end', facts: { stopHookActive: valid(false) } }))?.boundary, 'turn-end');
  for (const patch of [
    { nativeEvent: 'Stop', kind: 'turn-end', facts: { stopHookActive: valid(true) } },
    { nativeEvent: 'Stop', kind: 'turn-end', facts: {} },
    { identity: { status: 'invalid' } },
    { harness: 'agy' }, { nativeEvent: 'PostToolUse', kind: 'after-tool' }, { harness: 'codex', nativeEvent: 'Stop', kind: 'turn-end', facts: { stopHookActive: valid(false) } },
  ]) assert.equal(presenterRoute(event(patch)), null, JSON.stringify(patch));
});

test('a subagent tool call has no presenter route: the notice belongs to the root session', () => {
  // A Claude Code subagent's hook carries the root's identity and its own agent_id; a Codex worker names its root.
  assert.equal(presenterRoute(event({ facts: { childId: { status: 'missing' } } }))?.boundary, 'mid-turn');
  for (const childId of [valid('a1b2c3'), { status: 'invalid' }]) assert.equal(presenterRoute(event({ facts: { childId } })), null, childId.status);
  const worker = valid({ agentId: 'codex:worker', sessionId: 'worker', root: 'codex:sess' });
  assert.equal(presenterRoute(event({ harness: 'codex', identity: worker })), null);
});
