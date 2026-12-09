import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { LAUNCH_LIMITS, launchInput, makeLaunch, endLaunch, markLaunchLive } from '../../src/interaction/launch.js';
import * as L from '../../src/interaction/lifecycle.js';
import { HANDLE, NOW } from '../fixtures/interaction.js';

const input = (extra = {}) => ({ id: randomUUID(), launcher: HANDLE, label: 'band attempt worker 1', ...extra });
// The store stamps seq onto the entry and every unstamped log row; tests stamp the same way.
const stamp = (entry, seq) => ({ ...entry, seq, log: entry.log.map((row) => row.seq === null ? { ...row, seq } : row) });

test('launchInput accepts a valid launch and rejects bad ids, handles and labels', () => {
  const ok = input();
  assert.deepEqual(launchInput(ok), ok);
  const bad = [
    input({ id: 'not-a-uuid' }),
    input({ launcher: { ...HANDLE, host: 'h'.repeat(LAUNCH_LIMITS.handle) } }),
    input({ label: '' }),
    input({ label: 'x'.repeat(LAUNCH_LIMITS.label + 1) }),
    input({ label: 'two\nlines' }),
    { ...input(), extra: true },
    { id: randomUUID(), label: 'x' },
  ];
  for (const value of bad) assert.throws(() => launchInput(value), { code: 'INVALID_INPUT' });
});

test('a launch opens and ends, and the stored forms validate', () => {
  const opened = makeLaunch(launchInput(input()), NOW);
  assert.equal(opened.state, 'open'); assert.equal(opened.live, 'alive'); assert.equal(opened.endedAt, null);
  assert.deepEqual(L.validateEntry(stamp(opened, 1)), stamp(opened, 1));
  const ended = endLaunch(stamp(opened, 1), NOW + 5, 'left');
  assert.deepEqual([ended.state, ended.endedAt, ended.end, ended.live], ['ended', NOW + 5, 'left', 'alive']);
  assert.deepEqual(L.validateEntry(stamp(ended, 2)), stamp(ended, 2));
  const gone = endLaunch(stamp(opened, 1), NOW + 5, 'launcher gone');
  assert.deepEqual([gone.end, gone.live], ['launcher gone', 'gone']);
  L.validateEntry(stamp(gone, 2));
});

test('validateEntry rejects inconsistent launches', () => {
  const opened = stamp(makeLaunch(launchInput(input()), NOW), 1);
  const ended = stamp(endLaunch(opened, NOW + 5, 'left'), 2);
  const bad = [
    { ...ended, end: null },
    { ...opened, endedAt: NOW + 1 },
    { ...opened, extra: true },
    { ...opened, purpose: 'other' },
    { ...opened, live: 'gone' },
    { ...ended, live: 'gone', end: 'left', endedAt: NOW + 5 },
    { ...stamp(endLaunch(opened, NOW + 5, 'launcher gone'), 2), live: 'alive' },
    { ...opened, label: 'x'.repeat(LAUNCH_LIMITS.label + 1) },
  ];
  for (const value of bad) assert.throws(() => L.validateEntry(value), { code: 'INVALID_ENTRY' });
});

test('launch lifecycle: terminal only when ended, untouched by the clock, no deadline', () => {
  const opened = stamp(makeLaunch(launchInput(input()), NOW), 1);
  const ended = stamp(endLaunch(opened, NOW + 5, 'left'), 2);
  assert.equal(L.isTerminal(opened), false); assert.equal(L.isTerminal(ended), true);
  for (const at of [NOW, NOW + 1e12]) {
    assert.deepEqual(L.applyClock(opened, at), { entry: opened, changed: false, error: null });
    assert.deepEqual(L.applyClock(ended, at), { entry: ended, changed: false, error: null });
  }
  assert.equal(L.nextDeadline(opened), null); assert.equal(L.nextDeadline(ended), null);
});

test('liveness flips keep a bounded log', () => {
  let launch = stamp(makeLaunch(launchInput(input()), NOW), 1);
  for (let i = 1; i <= 20; i++) launch = stamp(markLaunchLive(launch, NOW + i, i % 2 ? 'unknown' : 'alive'), i + 1);
  assert.ok(launch.log.length <= LAUNCH_LIMITS.log);
  assert.equal(launch.live, 'alive');
  L.validateEntry(launch);
});
