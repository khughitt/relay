import test from 'node:test';
import assert from 'node:assert/strict';
import { added, BOUNDS, quantile, verdict } from '../../../scripts/hop-latency/statistics.mjs';

// A run whose three operations add the given p99 latencies, in milliseconds.
const run = ({ read = 0, answer = 0, defer = 0 }) => Object.fromEntries(Object.entries({ read, answer, defer })
  .map(([operation, p99]) => [operation, { added: { p50: 0, p99 } }]));

test('quantile uses the nearest rank', () => {
  const samples = [50, 15, 40, 20, 35]; // unsorted, and left as given
  assert.deepEqual([0.05, 0.3, 0.4, 0.5, 0.99, 1].map((q) => quantile(samples, q)), [15, 20, 20, 35, 50, 50]);
  assert.deepEqual(samples, [50, 15, 40, 20, 35]);
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.deepEqual([quantile(hundred, 0.5), quantile(hundred, 0.99)], [50, 99]);
  assert.throws(() => quantile([], 0.5), /no samples/);
});

test('added latency is the difference of quantiles', () => {
  // Pairing the samples instead would give a p50 of 2 and a p99 of 99.
  assert.deepEqual(added([100, 3, 5], [1, 2, 3]), { p50: 3, p99: 97 });
  assert.deepEqual(added([1, 2, 3], [2, 3, 4]), { p50: -1, p99: -1 });
});

test('a first run within the bound passes', () => {
  const judged = verdict([run({ read: 5, answer: 10, defer: 10 })]); // at the bound is within it
  assert.deepEqual(judged, { outcome: 'pass', operations: {
    read: { bound: 5, p99: [5], judged: 5, outcome: 'pass' },
    answer: { bound: 10, p99: [10], judged: 10, outcome: 'pass' },
    defer: { bound: 10, p99: [10], judged: 10, outcome: 'pass' } } });
});

test('an over-bound run is judged on the median of three', () => {
  const answers = (...p99) => verdict(p99.map((answer) => run({ answer })));
  assert.equal(answers(12).outcome, 'repeat');
  assert.deepEqual(answers(12, 4, 6).operations.answer, { bound: 10, p99: [12, 4, 6], judged: 6, outcome: 'pass' });
  assert.equal(answers(12, 4, 6).outcome, 'pass');
  assert.deepEqual(answers(12, 11, 4).operations.answer, { bound: 10, p99: [12, 11, 4], judged: 11, outcome: 'breach' });
  assert.equal(answers(12, 11, 4).outcome, 'breach');
  // The rule knows one run or three, and gives no reason to repeat a run that passed.
  assert.throws(() => answers(12, 11), /one run, or three/);
  assert.throws(() => answers(9, 11, 12), /one run, or three/);
});

test('each operation has its own bound', () => {
  assert.deepEqual(BOUNDS, { read: 5, answer: 10, defer: 10 });
  assert.equal(verdict([run({ read: 6 })]).outcome, 'repeat');
  assert.equal(verdict([run({ answer: 6, defer: 6 })]).outcome, 'pass');
  const judged = verdict([run({ read: 6, defer: 11 }), run({ read: 7, defer: 9 }), run({ read: 4, defer: 9 })]);
  assert.deepEqual(Object.entries(judged.operations).map(([operation, { outcome }]) => [operation, outcome]),
    [['read', 'breach'], ['answer', 'pass'], ['defer', 'pass']]);
  assert.equal(judged.outcome, 'breach');
});
