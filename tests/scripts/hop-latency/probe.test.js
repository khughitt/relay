import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOUNDS, verdict } from '../../../scripts/hop-latency/statistics.mjs';
import { until } from '../../fixtures/wait.js';

const PROBE = fileURLToPath(new URL('../../../scripts/hop-latency/probe.mjs', import.meta.url));
const SMALL = ['--reads', '20', '--writes', '5'];

// The probe, given PATH and a temporary HOME and nothing else of this environment. `ended` is how it exited and
// what it wrote.
async function startProbe(t, args) {
  const home = await mkdtemp(join(tmpdir(), 'relay-test-'));
  const child = spawn(process.execPath, [PROBE, ...args], { cwd: home, env: { PATH: process.env.PATH, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => { output[name] += text; });
  const ended = once(child, 'close').then(([code]) => ({ code, ...output }));
  t.after(async () => { child.kill('SIGTERM'); await ended; await rm(home, { recursive: true, force: true }); });
  return { child, home, output, ended };
}
// What the probe says on stderr once its processes run: their pids, and the directory it made for them.
const announced = ({ stderr }) => JSON.parse(/^started (\{.*\})$/m.exec(stderr)?.[1] ?? 'null');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
const left = ({ service, adapter, directory }) => ({ service: alive(service), adapter: alive(adapter), directory: existsSync(directory) });
const NOTHING = { service: false, adapter: false, directory: false };

test('a small run reports every operation on both paths', async (t) => {
  const probe = await startProbe(t, [...SMALL, '--out', 'result.json']);
  const { code, stdout, stderr } = await probe.ended;
  assert.ok(code === 0 || code === 1, stderr);
  const result = JSON.parse(stdout);
  assert.deepEqual(JSON.parse(await readFile(join(probe.home, 'result.json'), 'utf8')), result);

  assert.equal(result.node, process.version);
  assert.equal(result.host, hostname());
  assert.match(result.revision, /^[0-9a-f]{40}(-dirty)?$/);
  assert.ok(Date.now() - Date.parse(result.measuredAt) < 600_000, result.measuredAt);
  for (const run of result.runs) {
    assert.equal(run.loadavg.length, 3);
    for (const [operation, count] of [['read', 20], ['answer', 5], ['defer', 5]]) {
      const { builtin, adapter, added } = run[operation];
      for (const path of [builtin, adapter]) {
        assert.equal(path.count, count);
        assert.ok(path.p50 > 0 && path.p99 >= path.p50, JSON.stringify(path));
      }
      for (const q of ['p50', 'p99']) assert.ok(Math.abs(added[q] - (adapter[q] - builtin[q])) < 0.002, `${operation} ${q}`); // reported to the microsecond
    }
  }
  // Too few samples to judge the hop by, so either verdict will do; the exit code and the repeats must follow from it.
  const over = Object.entries(BOUNDS).some(([operation, bound]) => result.runs[0][operation].added.p99 > bound);
  assert.equal(result.runs.length, over ? 3 : 1);
  assert.deepEqual(result.verdict, verdict(result.runs));
  assert.equal(code, result.verdict.outcome === 'pass' ? 0 : 1);
});

test('the probe leaves no process behind', async (t) => {
  const { code, stdout, stderr } = await (await startProbe(t, SMALL)).ended;
  assert.ok(code === 0 || code === 1, stderr);
  const { pids } = JSON.parse(stdout), started = announced({ stderr });
  assert.deepEqual(pids, { service: started.service, adapter: started.adapter });
  assert.deepEqual(left(started), NOTHING);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} stops the probe and what it started`, async (t) => {
    const probe = await startProbe(t, ['--reads', '1000000']);
    const started = await until(() => announced(probe.output), { timeoutMs: 20_000, what: 'the probe to start its processes' });
    assert.deepEqual(left(started), { service: true, adapter: true, directory: true });
    probe.child.kill(signal);
    const ended = await probe.ended;
    assert.equal(ended.code, code, ended.stderr);
    assert.equal(ended.stdout, '');
    assert.deepEqual(left(started), NOTHING);
  });
}

test('a run that cannot be measured is not a breach', async (t) => {
  const { code, stdout, stderr } = await (await startProbe(t, ['--reads', '0'])).ended;
  assert.deepEqual({ code, stdout }, { code: 2, stdout: '' });
  assert.match(stderr, /--reads must be a positive integer/);
});
