import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { LOAD_SNAPSHOT_KEYS } from '../../../scripts/hook-qualification/contention.mjs';
import { parseArgs, priorRouteAction, runMain } from '../../../scripts/hook-qualification/run.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RUN_MJS = fileURLToPath(new URL('../../../scripts/hook-qualification/run.mjs', import.meta.url));
const WORKLOAD_FILE = fileURLToPath(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url));
const workload = JSON.parse(readFileSync(WORKLOAD_FILE, 'utf8'));
const q = workload.qualification;
const COMMIT = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/' } }).trim();
const PACKAGE = 'e'.repeat(64), SCRIPT = 'f'.repeat(64), MEASURED = 'a'.repeat(64);
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const loadWith = (load1) => Object.fromEntries(LOAD_SNAPSHOT_KEYS.map((k) => [k, `${load1} 0.30 0.20 1/200 100`]));
const sample = (ms, stateDir) => ({
  elapsedMs: ms, ok: true, statuses: ['exited 0', 'exited 0'], survivors: [], invocations: 3, stderr: '', stateDir,
  branches: [{ name: 'deployed-relay', startedMs: 0, elapsedMs: ms }, { name: 'turn-pause', startedMs: 1, elapsedMs: ms / 2 }],
});
const candSample = (ms, stateDir) => ({ ...sample(ms, stateDir), statuses: ['exited 0'], branches: [{ name: 'candidate-relay', startedMs: 0, elapsedMs: ms }] });

function makeManifest(event) {
  return {
    schema: 1, host: 'host-a', harness: 'claude-code', version: '2.1.322', mode: 'interactive', event,
    baselineKind: 'deployed-relay-plus-native',
    settings: { repository: 'hq', commit: '9'.repeat(40), path: 'harnesses/claude/settings.json', blob: '8'.repeat(40) },
    inventory: { relayedEvents: ['PreToolUse', 'Stop', 'UserPromptSubmit'] },
    deployed: { version: '0.3.0', relayEntry: '/deployed/relay.js', packageSha256: PACKAGE, configSha256: 'b'.repeat(64), config: 'dep.json', fileList: 'files.sha256', outerMs: 600000 },
    schedule: { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' },
    branches: [
      { name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', '"$@"', '_', '@NODE@', '@DEPLOYED@', 'hook', '--harness', 'claude-code', '--outer-ms', '600000', '--subscribers', '@CONFIG@/dep.json', event] },
      { name: 'turn-pause', role: 'native', migrates: true, argv: ['/bin/sh', '-c', 'y'] },
    ],
    replacementMap: [
      { invocation: 'ops-guard', baseline: 'deployed-relay:ops-guard', candidate: 'candidate:ops-guard' },
      { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
      { invocation: 'turn-pause', baseline: 'turn-pause', candidate: 'candidate:turn-pause' },
    ],
    fixture: 'fixture',
    payload: { session_id: 's1', hook_event_name: event },
    candidate: { config: 'cand.json', configSha256: 'c'.repeat(64) },
  };
}

function makeResult(event, setSha, { cpus = 32, load1 = '0.40', warmCandMs = 140, mode = 'measure' } = {}) {
  const c = q.conditions;
  const pair = (n, base, cand, dirs) => ({
    baseline: range(n, (i) => sample(base, dirs ? `/s/b${i}` : '/s/warm-b')),
    candidate: range(n, (i) => candSample(cand, dirs ? `/s/c${i}` : '/s/warm-c')),
  });
  return {
    schema: 1, mode, route: { harness: 'claude-code', event, outerMs: 20000 }, host: 'host-a', runtime: process.version,
    cpus, load: load1 === null ? {} : loadWith(load1), harnessAncestor: { pid: 4100, resolved: 4100 },
    candidate: { commit: COMMIT, dirty: false, configSha256: 'c'.repeat(64), measuredConfigSha256: MEASURED },
    manifest: makeManifest(event), manifestSetSha256: setSha, deployedDigest: PACKAGE,
    workLists: { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'], candidate: ['candidate:ops-guard', 'candidate:turn-pause', 'candidate:familiar'] },
    fixtures: {
      baseline: { 'deployed-relay:ops-guard': SCRIPT, 'deployed-relay:familiar': SCRIPT, 'turn-pause': SCRIPT },
      candidate: { 'candidate:ops-guard': SCRIPT, 'candidate:familiar': SCRIPT, 'candidate:turn-pause': SCRIPT },
    },
    conditions: {
      supervisorAlone: range(c.supervisorAlone.samples, () => ({ startupMs: 60, cleanupMs: 5, combinedMs: 70, cleanup: 'complete' })),
      warm: pair(c.warm.samples, 100, warmCandMs, false),
      cold: pair(c.cold.samples, 150, 200, true),
      missing: range(c.missing.samples, () => ({ elapsedMs: 120, ok: true, expected: 'refusal', observed: 'refusal', fallback: false, survivors: [] })),
      timeout: range(c.timeout.samples, () => ({ elapsedMs: 1300, ok: true, cleanup: 'complete', survivors: [] })),
      concurrent: { ...pair(c.concurrent.batches * c.concurrent.batchSize, 160, 220, false), lostOccurrences: 0 },
      noSubscriber: { deployed: range(c.noSubscriber.samples, () => 80), candidate: range(c.noSubscriber.samples, () => 85), native: range(c.noSubscriber.samples, () => 3), failures: [], starts: { candidate: false } },
    },
  };
}

test('CLI rejects mutually exclusive or invalid load flags and missing qualification.contention with exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-run-cli-'));
  try {
    const env = { PATH: '/usr/bin:/bin', HOME: dir };
    for (const [label, extra, pattern] of [
      ['mutual exclusion', ['--require-idle', '--max-load-per-core', '0.5'], /mutually exclusive/i],
      ['zero max-load', ['--max-load-per-core', '0'], /max-load-per-core/i],
      ['negative max-load', ['--max-load-per-core', '-0.2'], /max-load-per-core/i],
      ['non-numeric max-load', ['--max-load-per-core', 'abc'], /max-load-per-core/i],
    ]) {
      const r = spawnSync(process.execPath, [RUN_MJS, '--output', join(dir, 'out'), '--candidate', REPO_ROOT, '--baseline-manifest', join(dir, 'set.json'), '--workload', WORKLOAD_FILE, '--measure', ...extra], { encoding: 'utf8', env });
      assert.equal(r.status, 2, `${label}: ${r.stderr}`);
      assert.match(r.stderr, pattern, label);
    }

    // Plan round 2 F2: frozen workload copy lacking qualification.contention refuses at startup in both --pilot and --measure.
    const oldWorkload = structuredClone(workload);
    delete oldWorkload.qualification.contention;
    const oldWorkloadPath = join(dir, 'old-workload.json');
    writeFileSync(oldWorkloadPath, JSON.stringify(oldWorkload));
    const setPath = join(dir, 'set.json');
    writeFileSync(setPath, JSON.stringify({ schema: 1, host: 'host-a', manifests: [makeManifest('PreToolUse')] }));
    for (const modeFlag of ['--pilot', '--measure']) {
      const r = spawnSync(process.execPath, [RUN_MJS, '--output', join(dir, 'out'), '--candidate', REPO_ROOT, '--baseline-manifest', setPath, '--workload', oldWorkloadPath, modeFlag], { encoding: 'utf8', env });
      assert.equal(r.status, 2, `${modeFlag}: ${r.stderr}`);
      assert.match(r.stderr, /qualification\.contention/, modeFlag);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('priorRouteAction skips passed routes and genuine idle misses while re-measuring inconclusive results', () => {
  const setSha = '1'.repeat(64);
  assert.equal(priorRouteAction({ prior: null, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'run');
  const passed = makeResult('PreToolUse', setSha, { load1: '0.40', warmCandMs: 140 });
  assert.equal(priorRouteAction({ prior: passed, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'skip');
  assert.equal(priorRouteAction({ prior: passed, commit: '0'.repeat(40), manifestSetSha256: setSha, mode: 'measure', workload }), 'run');
  const busyPassed = makeResult('PreToolUse', setSha, { load1: '8.00', warmCandMs: 140 });
  assert.equal(priorRouteAction({ prior: busyPassed, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'skip');
  const idleMiss = makeResult('Stop', setSha, { load1: '0.40', warmCandMs: 250 });
  assert.equal(priorRouteAction({ prior: idleMiss, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'skip');
  const busyMiss = makeResult('UserPromptSubmit', setSha, { load1: '6.00', warmCandMs: 250 });
  assert.equal(priorRouteAction({ prior: busyMiss, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'remeasure');
  const highLoad = makeResult('UserPromptSubmit', setSha, { load1: '12.00', warmCandMs: 140 });
  assert.equal(priorRouteAction({ prior: highLoad, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'remeasure');
  const missingLoad = makeResult('UserPromptSubmit', setSha, { load1: null, warmCandMs: 140 });
  assert.equal(priorRouteAction({ prior: missingLoad, commit: COMMIT, manifestSetSha256: setSha, mode: 'measure', workload }), 'remeasure');
  const pilotPrior = makeResult('PreToolUse', setSha, { load1: '25.00', mode: 'pilot' });
  assert.equal(priorRouteAction({ prior: pilotPrior, commit: COMMIT, manifestSetSha256: setSha, mode: 'pilot', workload }), 'skip');
});

test('runMain enforces --measure preflight exit 75, --require-idle, --allow-contested, --pilot exemption, and Condition 1 inconclusive reruns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-run-main-'));
  try {
    const setPath = join(dir, 'set.json');
    writeFileSync(setPath, JSON.stringify({
      schema: 1,
      host: 'host-a',
      manifests: [makeManifest('PreToolUse'), makeManifest('Stop'), makeManifest('UserPromptSubmit')],
    }));
    const setSha = sha(setPath);
    const baseArgs = (out, extra = []) => ['--candidate', REPO_ROOT, '--baseline-manifest', setPath, '--workload', WORKLOAD_FILE, '--output', out, ...extra];

    // 1. --measure at load1 = 12.0 on 32-core (> 10.88) -> returns 75 without spawning or writing results.
    const out1 = join(dir, 'out-contested');
    const spawned1 = [];
    const rc1 = await runMain(baseArgs(out1, ['--measure']), {
      readLoad: () => '12.00 9.00 7.00 4/400 1',
      cpuCount: () => 32,
      spawnRoute: (m) => { spawned1.push(m.event); return { status: 0 }; },
    });
    assert.equal(rc1, 75);
    assert.deepEqual(spawned1, []);

    // 2. --measure --allow-contested at load1 = 12.0 -> invokes spawnRoute.
    const out2 = join(dir, 'out-allow');
    const spawned2 = [];
    const rc2 = await runMain(baseArgs(out2, ['--measure', '--allow-contested', '--route', 'claude-code:PreToolUse']), {
      readLoad: () => '12.00 9.00 7.00 4/400 1',
      cpuCount: () => 32,
      spawnRoute: (m) => {
        spawned2.push(m.event);
        const routeOut = join(out2, `claude-code-${m.event}`);
        mkdirSync(routeOut, { recursive: true });
        writeFileSync(join(routeOut, `${process.version}.json`), JSON.stringify(makeResult(m.event, setSha, { load1: '0.40' })));
        return { status: 0 };
      },
    });
    assert.equal(rc2, 0);
    assert.deepEqual(spawned2, ['PreToolUse']);

    // 3. --measure --require-idle on 8-core: load1 2.20 passes (<= 2.60), load1 2.80 returns 75.
    const out3a = join(dir, 'out-idle8-ok');
    const spawned3a = [];
    const rc3a = await runMain(baseArgs(out3a, ['--measure', '--require-idle', '--route', 'claude-code:PreToolUse']), {
      readLoad: () => '2.20 1.50 1.00 1/200 1',
      cpuCount: () => 8,
      spawnRoute: (m) => {
        spawned3a.push(m.event);
        const routeOut = join(out3a, `claude-code-${m.event}`);
        mkdirSync(routeOut, { recursive: true });
        writeFileSync(join(routeOut, `${process.version}.json`), JSON.stringify(makeResult(m.event, setSha, { cpus: 8, load1: '2.20' })));
        return { status: 0 };
      },
    });
    assert.equal(rc3a, 0);
    assert.deepEqual(spawned3a, ['PreToolUse']);

    const out3b = join(dir, 'out-idle8-busy');
    const spawned3b = [];
    const rc3b = await runMain(baseArgs(out3b, ['--measure', '--require-idle', '--route', 'claude-code:PreToolUse']), {
      readLoad: () => '2.80 1.80 1.20 2/200 1',
      cpuCount: () => 8,
      spawnRoute: (m) => { spawned3b.push(m.event); return { status: 0 }; },
    });
    assert.equal(rc3b, 75);
    assert.deepEqual(spawned3b, []);

    // 4. --pilot at load1 = 30.0 never refuses on load.
    const out4 = join(dir, 'out-pilot');
    const spawned4 = [];
    const rc4 = await runMain(baseArgs(out4, ['--pilot', '--route', 'claude-code:PreToolUse']), {
      readLoad: () => '30.00 25.00 20.00 8/400 1',
      cpuCount: () => 32,
      spawnRoute: (m) => {
        spawned4.push(m.event);
        const routeOut = join(out4, `claude-code-${m.event}`);
        mkdirSync(routeOut, { recursive: true });
        writeFileSync(join(routeOut, `${process.version}-pilot.json`), JSON.stringify(makeResult(m.event, setSha, { mode: 'pilot' })));
        return { status: 0 };
      },
    });
    assert.equal(rc4, 0);
    assert.deepEqual(spawned4, ['PreToolUse']);

    // 5. Condition 1 (3-route rerun): passed (PreToolUse) and genuine idle miss (Stop) are kept; inconclusive (UserPromptSubmit) is re-measured.
    const out5 = join(dir, 'out-rerun');
    const seed = (event, opts) => {
      const routeOut = join(out5, `claude-code-${event}`);
      mkdirSync(routeOut, { recursive: true });
      const file = join(routeOut, `${process.version}.json`);
      const text = JSON.stringify(makeResult(event, setSha, opts));
      writeFileSync(file, text);
      return { file, text };
    };
    const passedSeed = seed('PreToolUse', { load1: '0.40', warmCandMs: 140 });
    const idleMissSeed = seed('Stop', { load1: '0.40', warmCandMs: 250 });
    const inconclusiveSeed = seed('UserPromptSubmit', { load1: '12.50', warmCandMs: 140 });

    // First rerun hits child exit 75 on UserPromptSubmit: returns 75 immediately and preserves all three files intact.
    const spawned5a = [];
    const rc5a = await runMain(baseArgs(out5, ['--measure']), {
      readLoad: () => '0.50 0.40 0.30 1/200 1',
      cpuCount: () => 32,
      spawnRoute: (m) => { spawned5a.push(m.event); return { status: 75 }; },
    });
    assert.equal(rc5a, 75);
    assert.deepEqual(spawned5a, ['UserPromptSubmit']);
    assert.equal(readFileSync(passedSeed.file, 'utf8'), passedSeed.text);
    assert.equal(readFileSync(idleMissSeed.file, 'utf8'), idleMissSeed.text);
    assert.equal(readFileSync(inconclusiveSeed.file, 'utf8'), inconclusiveSeed.text);

    // Second rerun succeeds for UserPromptSubmit: skips PreToolUse (passed) and Stop (idle miss), replaces only UserPromptSubmit.
    const spawned5b = [];
    const rc5b = await runMain(baseArgs(out5, ['--measure']), {
      readLoad: () => '0.50 0.40 0.30 1/200 1',
      cpuCount: () => 32,
      spawnRoute: (m) => {
        spawned5b.push(m.event);
        writeFileSync(inconclusiveSeed.file, JSON.stringify(makeResult(m.event, setSha, { load1: '0.50', warmCandMs: 140 })));
        return { status: 0 };
      },
    });
    // Stop still has a genuine idle miss so overall local findings count is 1 (exit 1), while only UserPromptSubmit re-measured.
    assert.equal(rc5b, 1);
    assert.deepEqual(spawned5b, ['UserPromptSubmit']);
    assert.equal(readFileSync(passedSeed.file, 'utf8'), passedSeed.text, 'passed route file untouched');
    assert.equal(readFileSync(idleMissSeed.file, 'utf8'), idleMissSeed.text, 'genuine idle miss file untouched');
    assert.equal(JSON.parse(readFileSync(inconclusiveSeed.file, 'utf8')).load.start, '0.50 0.30 0.20 1/200 100');
    // 6. Direct --one route invocation also enforces preflight exit 75 before touching disk.
    const out6 = join(dir, 'out-one-contested');
    const rc6 = await runMain(baseArgs(out6, ['--measure', '--one', 'claude-code:PreToolUse']), {
      readLoad: () => '12.00 9.00 7.00 4/400 1',
      cpuCount: () => 32,
    });
    assert.equal(rc6, 75);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseArgs parses new contention flags cleanly', () => {
  const opts = parseArgs(['--output', '/tmp/o', '--measure', '--max-load-per-core', '0.25', '--allow-contested']);
  assert.equal(opts.maxLoadPerCore, 0.25);
  assert.equal(opts['allow-contested'], true);
  assert.equal(opts['require-idle'], undefined);
});
