import test from 'node:test';
import assert from 'node:assert/strict';
import { NOTICE_ROUTES, noticeRoute, routeDisposition } from '../../src/routes/notice-routes.js';
import { HARNESSES } from '../../src/harnesses.js';

test('the notice route table holds the three planned rows, frozen', () => {
  assert.ok(Object.isFrozen(NOTICE_ROUTES));
  for (const row of NOTICE_ROUTES) {
    assert.ok(Object.isFrozen(row) && Object.isFrozen(row.argv));
    assert.deepEqual(Object.keys(row).sort(), ['argv', 'boundary', 'encoder', 'harness', 'mode', 'nativeEvent', 'role']);
    assert.equal(row.role, 'guard');
    assert.equal(row.mode, 'interactive');
  }
  assert.deepEqual(NOTICE_ROUTES.map((r) => [r.harness, r.nativeEvent, r.boundary, r.argv.join(' '), r.encoder]), [
    ['claude-code', 'Stop', 'turn-end', 'relay addressed stop --include-notices', 'stop-reason'],
    ['claude-code', 'PreToolUse', 'mid-turn', 'relay addressed context', 'context'],
    ['codex', 'PreToolUse', 'mid-turn', 'relay addressed context', 'context'],
  ]);
  assert.equal(noticeRoute('claude-code', 'turn-end')?.nativeEvent, 'Stop');
  assert.equal(noticeRoute('codex', 'turn-end'), null);
  assert.equal(noticeRoute('agy', 'mid-turn'), null);
});

test('route disposition is per boundary, never ready, and names Codex gaps (R3, R6)', () => {
  const matrix = Object.fromEntries(HARNESSES.map((h) => [h, routeDisposition(h)]));
  assert.deepEqual(matrix['claude-code'], { disposition: 'route unconfirmed', boundaries: { 'mid-turn': 'route unconfirmed', 'turn-end': 'route unconfirmed' } });
  assert.deepEqual(matrix.codex, { disposition: 'route unconfirmed; blocked wait unsupported; turn-end unsupported',
    boundaries: { 'mid-turn': 'route unconfirmed', 'turn-end': 'unsupported' } });
  for (const harness of ['opencode', 'agy', 'pi']) {
    assert.deepEqual(matrix[harness], { disposition: 'unsupported', boundaries: { 'mid-turn': 'unsupported', 'turn-end': 'unsupported' } });
  }
  assert.ok(!JSON.stringify(matrix).includes('waiting for boundary'));
});
