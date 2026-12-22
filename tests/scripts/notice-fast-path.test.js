import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIGURATIONS, P95_BOUND_MS, createRunner, measure, parseArgs } from '../../scripts/notice-fast-path.js';

// A stub runner: each configuration's sample times are fixed offsets over the baseline, and the positive
// configuration reports one presenter run and one pointer per timed sample unless told otherwise.
function stub({ offsets = { baseline: 0, relay: 40, empty: 45, pending: 70, unavailable: 50 }, presenterRuns = 1, pointer = true } = {}) {
  const calls = [];
  return {
    calls,
    prepare: async (name) => { calls.push(['prepare', name]); },
    sample: async (name, index) => {
      calls.push(['sample', name, index]);
      const positive = name === 'pending';
      return { ms: 10 + offsets[name] + (index % 3), presenterRuns: positive ? presenterRuns : 0, pointer: positive && pointer };
    },
    finish: async (name) => { calls.push(['finish', name]); },
  };
}

test('the report gives p50 and p95 per configuration and judges 3-5 against the named baseline and relay dispatch', async () => {
  const runner = stub();
  const report = await measure({ runner, samples: 20, warmup: 2, baseline: '/deployed/relay.js' });
  assert.deepEqual(CONFIGURATIONS.map((c) => c.name), ['baseline', 'relay', 'empty', 'pending', 'unavailable']);
  assert.equal(P95_BOUND_MS, 100);
  assert.deepEqual([report.samples, report.warmup, report.bound], [20, 2, { p95DeltaMs: 100, baseline: '/deployed/relay.js' }]);
  assert.deepEqual(report.configurations.map((c) => [c.name, c.count, c.p50, c.p95]),
    [['baseline', 20, 11, 12], ['relay', 20, 51, 52], ['empty', 20, 56, 57], ['pending', 20, 81, 82], ['unavailable', 20, 61, 62]]);
  const byName = Object.fromEntries(report.configurations.map((c) => [c.name, c]));
  assert.deepEqual(byName.baseline.fromBaseline, null);
  assert.deepEqual(byName.relay.fromBaseline, { p50: 40, p95: 40 });
  assert.deepEqual([byName.relay.verdict, byName.baseline.verdict], [null, null]);
  for (const [name, fromBaseline, fromRelay] of [['empty', 45, 5], ['pending', 70, 30], ['unavailable', 50, 10]]) {
    assert.deepEqual([byName[name].fromBaseline.p95, byName[name].fromRelay.p95, byName[name].verdict], [fromBaseline, fromRelay, 'within'], name);
  }
  assert.deepEqual([byName.pending.presenterRuns, byName.pending.pointers], [20, 20]);
  assert.deepEqual([byName.empty.presenterRuns, byName.empty.pointers], [0, 0]);
  assert.equal(report.verdict, 'within');
  // Warmup samples run first and are neither timed nor counted; every configuration is prepared and finished.
  const pending = runner.calls.filter((c) => c[1] === 'pending');
  assert.deepEqual([pending[0], pending.at(-1), pending.length], [['prepare', 'pending'], ['finish', 'pending'], 24]);
});

test('a configuration whose p95 delta passes the bound is judged over, and so is the report', async () => {
  const report = await measure({ runner: stub({ offsets: { baseline: 0, relay: 40, empty: 45, pending: 101, unavailable: 50 } }), samples: 20, warmup: 0, baseline: 'native' });
  const pending = report.configurations.find((c) => c.name === 'pending');
  assert.deepEqual([pending.fromBaseline.p95, pending.verdict, report.verdict], [101, 'over', 'over']);
});

test('the positive path is refused unless every timed sample ran the presenter once and emitted its pointer', async () => {
  for (const [label, options] of [['no presenter run', { presenterRuns: 0 }], ['two presenter runs', { presenterRuns: 2 }], ['no pointer', { pointer: false }]]) {
    await assert.rejects(measure({ runner: stub(options), samples: 5, warmup: 1, baseline: 'native' }), { code: 'COUNT_MISMATCH' }, label);
  }
  await assert.rejects(measure({ runner: stub(), samples: 0, warmup: 0, baseline: 'native' }), { code: 'INVALID_INPUT' });
});

test('the baseline is always named: a deployed relay CLI or the native path', () => {
  assert.throws(() => parseArgs([]), { code: 'INVALID_INPUT', message: /--baseline/ });
  assert.throws(() => parseArgs(['--baseline', 'relay.js']), { code: 'INVALID_INPUT', message: /absolute/ });
  assert.equal(parseArgs(['--baseline', 'native']).baseline, 'native');
  assert.equal(parseArgs(['--baseline', '/deployed/relay.js', '--samples', '3']).baseline, '/deployed/relay.js');
});

for (const schema of [2, 3]) test(`a deployed baseline reading schema ${schema} runs in its own state, with the observer every relay configuration also runs`, { skip: process.platform !== 'linux' }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'relay-fast-path-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  // Two recorders stand in for the deployed relay, installed as a package, and this tree's relay.
  const log = join(tmp, 'calls');
  const recorder = async (name) => {
    const file = join(tmp, name, 'bin/relay.js');
    for (const dir of ['bin', 'src']) await mkdir(join(tmp, name, dir), { recursive: true });
    await writeFile(join(tmp, name, 'package.json'), '{"type":"module"}\n');
    await writeFile(join(tmp, name, 'src/subscribers.js'), `export const SCHEMA = ${schema};\n`);
    await writeFile(file, `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2), { schema, searchPath, subscribers } = JSON.parse(readFileSync(args[args.indexOf('--subscribers') + 1], 'utf8'));
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, event: args.at(-1), state: process.env.RELAY_STATE_DIR, schema, searchPath, subscribers }) + '\\n');
`);
    return file;
  };
  const runner = await createRunner({ tmp, entry: await recorder('candidate'), baseline: await recorder('deployed') });
  try {
    await writeFile(log, '');
    for (const name of ['baseline', 'relay', 'empty']) {
      await runner.prepare(name);
      await runner.sample(name, 0);
      await runner.finish(name);
    }
  } finally { await runner.close(); }
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls.map((c) => [c.name, c.event, c.subscribers.map((s) => [s.name, s.role])]), [
    ['deployed', 'PreToolUse', [['familiar', 'observer']]],
    ['candidate', 'PreToolUse', [['familiar', 'observer']]],
    ['candidate', 'PreToolUse', [['addressed', 'guard'], ['familiar', 'observer']]],
  ]);
  assert.notEqual(calls[0].state, calls[1].state);
  // The deployed relay gets the form it reads: schema 2 has no search path and no selected private fields.
  assert.deepEqual([calls[0].schema, calls[0].searchPath !== undefined, calls[0].subscribers[0].privateFields], schema === 2 ? [2, false, undefined] : [3, true, []]);
});

/** Live children of this process whose command line contains a marker. @param {string} marker */
async function liveChildren(marker) {
  const found = [];
  for (const pid of (await readdir('/proc')).filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(ppid) === process.pid && state !== 'Z' && (await readFile(`/proc/${pid}/cmdline`, 'utf8')).includes(marker)) found.push(pid);
    } catch {}
  }
  return found;
}

test('a runner whose setup fails releases its service, sleeper and temporary directory', { skip: process.platform !== 'linux' }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'relay-fast-path-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  // The registry publication hook fails: every resource is in place by then.
  const entry = join(tmp, 'failing-relay.js');
  await writeFile(entry, 'process.exit(3);\n');
  await assert.rejects(createRunner({ tmp, entry, baseline: 'native' }), { code: 'SAMPLE_FAILED' });
  assert.deepEqual((await readdir(tmp)).filter((name) => name !== 'failing-relay.js'), []);
  assert.deepEqual(await liveChildren('3600000'), []);
});
