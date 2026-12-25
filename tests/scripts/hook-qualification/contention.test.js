import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LOAD_SNAPSHOT_KEYS,
  requireContention,
  parseLoad1,
  readLoadSnapshot,
  idleLoad1Limit,
  maxLoad1Limit,
  resolvePreflightLimit,
  checkPreflightLoad,
  summarizeLoad,
  spreadsWithinIdleFloor,
} from '../../../scripts/hook-qualification/contention.mjs';

const workload = JSON.parse(readFileSync(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url), 'utf8'));

test('workload.json declares qualification.contention with 0.34 / 3.3 and 0.12 / 2.6 without altering Binding bounds', () => {
  assert.deepEqual(workload.qualification.contention, {
    idleLoadPerCore: 0.12,
    idleMinLoad1: 2.6,
    maxLoadPerCore: 0.34,
    maxMinLoad1: 3.3,
    idleBaselineSpreadMs: {
      warm: { p95: 20, p99: 30, max: 115 },
      cold: { p99: 35, max: 50 },
      concurrent: { p99: 60, max: 90 },
    },
  });
  assert.deepEqual(LOAD_SNAPSHOT_KEYS, ['start', 'supervisorAlone', 'warm', 'cold', 'missing', 'timeout', 'concurrent', 'end']);
});

test('requireContention rejects frozen workload copies lacking qualification.contention with QUALIFICATION_INPUT', () => {
  const c = requireContention(workload);
  assert.equal(c.maxLoadPerCore, 0.34);
  const missing = structuredClone(workload);
  delete missing.qualification.contention;
  assert.throws(() => requireContention(missing), { code: 'QUALIFICATION_INPUT', message: /qualification\.contention/ });
  assert.throws(() => requireContention({}), { code: 'QUALIFICATION_INPUT', message: /qualification\.contention/ });
  const badSpread = structuredClone(workload);
  delete badSpread.qualification.contention.idleBaselineSpreadMs.warm.p95;
  assert.throws(() => requireContention(badSpread), { code: 'QUALIFICATION_INPUT', message: /idleBaselineSpreadMs\.warm\.p95/ });
});

test('parseLoad1 parses finite non-negative leading floats and rejects invalid strings', () => {
  assert.equal(parseLoad1('0.42 0.31 0.25 1/200 12345'), 0.42);
  assert.equal(parseLoad1('0.00 0.00 0.00'), 0);
  assert.equal(parseLoad1('10.68 8.12 6.50 4/500 999'), 10.68);
  for (const bad of ['unavailable', '', '   ', '-0.5 0.1 0.1', 'NaN 0 0', 'Infinity 0 0', 'abc 0 0', null, undefined, 42]) {
    assert.equal(parseLoad1(/** @type {any} */ (bad)), null, String(bad));
  }
});

test('readLoadSnapshot reads /proc/loadavg on linux and formats os.loadavg() on non-linux platforms', () => {
  assert.equal(readLoadSnapshot({ platform: 'linux', readProc: () => '1.25 0.90 0.70 2/300 42\n' }), '1.25 0.90 0.70 2/300 42');
  assert.equal(readLoadSnapshot({ platform: 'linux', readProc: () => { throw new Error('ENOENT'); } }), 'unavailable');
  assert.equal(readLoadSnapshot({ platform: 'darwin', osLoadavg: () => [1.5, 1.25, 0.75] }), '1.50 1.25 0.75');
  assert.equal(readLoadSnapshot({ platform: 'darwin', osLoadavg: () => [NaN, 0, 0] }), 'unavailable');
});

test('idleLoad1Limit and maxLoad1Limit enforce self-load floors on 8-core hosts and scale on 32-core hosts', () => {
  const c = workload.qualification.contention;
  assert.equal(idleLoad1Limit(8, c), 2.6);
  assert.equal(maxLoad1Limit(8, c), 3.3);
  assert.equal(Number(idleLoad1Limit(32, c).toFixed(2)), 3.84);
  assert.equal(Number(maxLoad1Limit(32, c).toFixed(2)), 10.88);
});

test('resolvePreflightLimit and checkPreflightLoad enforce flags, mutual exclusion, and allowContested', () => {
  const c = workload.qualification.contention;
  assert.equal(Number(resolvePreflightLimit({ cpus: 32, contention: c }).toFixed(2)), 10.88);
  assert.equal(resolvePreflightLimit({ cpus: 8, contention: c, requireIdle: true }), 2.6);
  assert.equal(resolvePreflightLimit({ cpus: 8, contention: c, maxLoadPerCore: 0.25 }), 2);
  assert.throws(() => resolvePreflightLimit({ cpus: 8, contention: c, requireIdle: true, maxLoadPerCore: 0.25 }), { code: 'QUALIFICATION_INPUT', message: /mutually exclusive|cannot be combined/i });
  for (const bad of [0, -0.1, NaN, Infinity]) {
    assert.throws(() => resolvePreflightLimit({ cpus: 8, contention: c, maxLoadPerCore: bad }), { code: 'QUALIFICATION_INPUT' });
  }

  const ok = checkPreflightLoad({ loadText: '2.20 1.50 1.00 1/200 1', cpus: 8, contention: c, requireIdle: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.load1, 2.2);

  const high = checkPreflightLoad({ loadText: '11.50 8.00 6.00 3/400 1', cpus: 32, contention: c });
  assert.equal(high.ok, false);
  assert.match(high.message ?? '', /contested host: load1 11\.50 \(0\.36\/core on 32 CPUs\) exceeds limit 10\.88/);

  const unavail = checkPreflightLoad({ loadText: 'unavailable', cpus: 32, contention: c });
  assert.equal(unavail.ok, false);
  assert.match(unavail.message ?? '', /unavailable/);

  const allowed = checkPreflightLoad({ loadText: '28.00 20.00 15.00 9/400 1', cpus: 32, contention: c, allowContested: true });
  assert.equal(allowed.ok, true);
});

test('summarizeLoad requires integer cpus >= 1 and all 8 LOAD_SNAPSHOT_KEYS', () => {
  const c = workload.qualification.contention;
  const full = Object.fromEntries(LOAD_SNAPSHOT_KEYS.map((k, i) => [k, `${(1 + i * 0.2).toFixed(2)} 0.50 0.40 1/100 1`]));
  const s = summarizeLoad(full, 8, c);
  assert.equal(s.load1Max, 2.4);
  assert.equal(s.loadPerCoreMax, 0.3);
  assert.equal(s.idleLoad1Limit, 2.6);
  assert.equal(s.maxLoad1Limit, 3.3);
  assert.equal(s.exceededMaxLoad, false);

  const high = summarizeLoad({ ...full, concurrent: '3.40 2.00 1.00 2/100 1' }, 8, c);
  assert.equal(high.load1Max, 3.4);
  assert.equal(high.exceededMaxLoad, true);

  // Empty or partial load objects never pass vacuously.
  for (const [label, loadObj, cpuCount] of [
    ['empty object', {}, 32],
    ['missing end key', Object.fromEntries(LOAD_SNAPSHOT_KEYS.slice(0, 7).map((k) => [k, '0.50 0.40 0.30'])), 32],
    ['unavailable snapshot', { ...full, warm: 'unavailable' }, 32],
    ['invalid cpus 0', full, 0],
    ['missing cpus', full, undefined],
  ]) {
    const out = summarizeLoad(/** @type {any} */ (loadObj), /** @type {any} */ (cpuCount), c);
    assert.equal(out.load1Max, null, label);
    assert.equal(out.loadPerCoreMax, null, label);
    assert.equal(out.exceededMaxLoad, true, label);
  }
});

test('spreadsWithinIdleFloor checks exact boundaries across warm, cold, and concurrent', () => {
  const c = workload.qualification.contention;
  const atBoundary = {
    warm: { p50: 100, p95: 120, p99: 130, max: 215 },
    cold: { p50: 150, p99: 185, max: 200 },
    concurrent: { p50: 160, p99: 220, max: 250 },
  };
  assert.equal(spreadsWithinIdleFloor(atBoundary, c), true);
  assert.equal(spreadsWithinIdleFloor({ ...atBoundary, warm: { ...atBoundary.warm, p95: 120.1 } }, c), false);
  assert.equal(spreadsWithinIdleFloor({ ...atBoundary, cold: { ...atBoundary.cold, p99: 185.1 } }, c), false);
  assert.equal(spreadsWithinIdleFloor({ ...atBoundary, concurrent: { ...atBoundary.concurrent, max: 250.1 } }, c), false);
});
