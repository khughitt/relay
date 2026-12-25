import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { judge, classifySingleRuntime } from '../../../scripts/hook-qualification/judge.mjs';
import { LOAD_SNAPSHOT_KEYS } from '../../../scripts/hook-qualification/contention.mjs';
import { ADDRESSED_WORK_SHA256, FIXTURE_WORK_SHA256 } from '../../../scripts/hook-qualification/fixture-programs.mjs';
import { COMMIT } from '../../fixtures/qualification.js';

const workload = JSON.parse(readFileSync(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url), 'utf8'));
const q = workload.qualification;
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const PACKAGE = 'e'.repeat(64), SCRIPT = 'f'.repeat(64), MEASURED = 'a'.repeat(64);

test('the qualification workload is the frozen table, and the pilot bounds are unchanged', () => {
  assert.deepEqual(workload.pilot.migrated.bounds, { p95DeltaMs: 100, p99DeltaMs: 150, maxDeltaMs: 250, absoluteMaxMs: 1000 });
  assert.deepEqual({ outerMs: q.outerMs, timeoutMs: q.timeoutMs, contextChars: q.contextChars, payloadBytes: q.payloadBytes, wallMs: q.wallMs },
    { outerMs: 20000, timeoutMs: 1000, contextChars: 64, payloadBytes: 1024, wallMs: 600000 });
  // Design revision 8: one host per platform; the table sets no host count.
  assert.equal('hosts' in q, false);
  assert.deepEqual(q.conditions, {
    warm: { warmups: 20, samples: 200, bounds: { p95DeltaMs: 100, p99DeltaMs: 150, maxDeltaMs: 250, absoluteMaxMs: 1000 } },
    cold: { samples: 50, bounds: { p99DeltaMs: 200, maxDeltaMs: 300, absoluteMaxMs: 1500 } },
    missing: { samples: 50, bounds: { maxMs: 1000 } },
    timeout: { samples: 20, bounds: { overTimeoutMs: 750 } },
    concurrent: { batches: 20, batchSize: 4, bounds: { p99DeltaMs: 250, maxDeltaMs: 500, absoluteMaxMs: 2000 } },
    supervisorAlone: { samples: 50, bounds: { combinedP99Ms: 150, combinedMaxMs: 250 } },
    noSubscriber: { warmups: 20, samples: 200 },
  });
  assert.deepEqual(Object.keys(q.schedules).sort(), ['agy', 'claude-code', 'codex']);
  assert.deepEqual(q.schedules['claude-code'], { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' });
  assert.equal(q.schedules.codex.kind, 'parallel');
  assert.match(q.schedules.codex.evidence, /relay-ab1911.*Codex 0\.172\.0/);
  assert.equal(q.schedules.agy.kind, 'serial');
  assert.match(q.schedules.agy.evidence, /relay-54099a.*agy 1\.6\.2/);
});

// One complete, passing result for one host and runtime; each test perturbs a copy.
const sample = (ms, stateDir, over = {}) => ({ elapsedMs: ms, ok: true, statuses: ['exited 0', 'exited 0'], survivors: [], invocations: 3, stderr: '', stateDir,
  branches: [{ name: 'deployed-relay', startedMs: 0, elapsedMs: ms }, { name: 'turn-pause', startedMs: 1, elapsedMs: ms / 2 }], ...over });
const candidateSample = (ms, stateDir, over = {}) => ({ ...sample(ms, stateDir), statuses: ['exited 0'], branches: [{ name: 'candidate-relay', startedMs: 0, elapsedMs: ms }], ...over });
function manifest(host) {
  return { schema: 1, host, harness: 'claude-code', version: '2.1.322', mode: 'interactive', event: 'PreToolUse', baselineKind: 'deployed-relay-plus-native',
    settings: { repository: 'hq', commit: '9'.repeat(40), path: 'harnesses/claude/settings.json', blob: '8'.repeat(40) },
    inventory: { relayedEvents: ['PreToolUse', 'Stop'] },
    deployed: { version: '0.3.0', relayEntry: '/deployed/relay.js', packageSha256: PACKAGE, configSha256: 'b'.repeat(64) },
    schedule: { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' },
    branches: [{ name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', 'x'] }, { name: 'turn-pause', role: 'native', migrates: true, argv: ['/bin/sh', '-c', 'y'] }],
    replacementMap: [
      { invocation: 'ops-guard', baseline: 'deployed-relay:ops-guard', candidate: 'candidate:ops-guard' },
      { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
      { invocation: 'turn-pause', baseline: 'turn-pause', candidate: 'candidate:turn-pause' }],
    candidate: { configSha256: 'c'.repeat(64) } };
}
const idleLoad = (load1 = '0.40') => Object.fromEntries(LOAD_SNAPSHOT_KEYS.map((k) => [k, `${load1} 0.30 0.20 1/200 100`]));
function result(host, runtime) {
  const c = q.conditions;
  const pair = (n, base, cand, dirs) => ({ baseline: range(n, (i) => sample(base, dirs ? `/s/${host}/${runtime}/b${i}` : `/s/${host}/${runtime}/warm-b`)),
    candidate: range(n, (i) => candidateSample(cand, dirs ? `/s/${host}/${runtime}/c${i}` : `/s/${host}/${runtime}/warm-c`)) });
  return {
    schema: 1, mode: 'measure', route: { harness: 'claude-code', event: 'PreToolUse', outerMs: 20000 }, host, runtime, cpus: 32, load: idleLoad(), harnessAncestor: { pid: 4100, resolved: 4100 },
    candidate: { commit: COMMIT, dirty: false, configSha256: 'c'.repeat(64), measuredConfigSha256: MEASURED }, manifest: manifest(host), deployedDigest: PACKAGE,
    workLists: { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'], candidate: ['candidate:ops-guard', 'candidate:turn-pause', 'candidate:familiar'] },
    fixtures: { baseline: { 'deployed-relay:ops-guard': SCRIPT, 'deployed-relay:familiar': SCRIPT, 'turn-pause': SCRIPT },
      candidate: { 'candidate:ops-guard': SCRIPT, 'candidate:familiar': SCRIPT, 'candidate:turn-pause': SCRIPT } },
    conditions: {
      supervisorAlone: range(c.supervisorAlone.samples, () => ({ startupMs: 60, cleanupMs: 5, combinedMs: 70, cleanup: 'complete' })),
      warm: pair(c.warm.samples, 100, 140, false),
      cold: pair(c.cold.samples, 150, 200, true),
      missing: range(c.missing.samples, () => ({ elapsedMs: 120, ok: true, expected: 'refusal', observed: 'refusal', fallback: false, survivors: [] })),
      timeout: range(c.timeout.samples, () => ({ elapsedMs: 1300, ok: true, cleanup: 'complete', survivors: [] })),
      concurrent: { ...pair(c.concurrent.batches * c.concurrent.batchSize, 160, 220, false), lostOccurrences: 0 },
      noSubscriber: { deployed: range(c.noSubscriber.samples, () => 80), candidate: range(c.noSubscriber.samples, () => 85), native: range(c.noSubscriber.samples, () => 3), failures: [], starts: { candidate: false } },
    },
  };
}
const completePair = () => ['host-a', 'host-b'].flatMap((host) => ['v22.23.2', 'v26.5.0'].map((runtime) => result(host, runtime)));
const oneHost = () => completePair().filter((r) => r.host === 'host-a');
const failing = (mutate) => { const samples = completePair(); mutate(samples); return judge(samples, workload); };

test('a complete pair of hosts, each on Node 22 and the development runtime, passes', () => {
  const verdict = judge(completePair(), workload);
  assert.deepEqual(verdict.failures, []);
  assert.equal(verdict.passed, true);
  assert.ok(verdict.rows.some((r) => r.host === 'host-b' && r.runtime === 'v26.5.0' && r.case === 'warm candidate'));
  assert.deepEqual(verdict.evidence.map((e) => e.split(' ', 1)[0]).sort(), ['host=host-a', 'host=host-a', 'host=host-b', 'host=host-b']);
  assert.ok(verdict.evidence.every((e) => e.includes(COMMIT) && e.includes('claude-code PreToolUse') && / outerMs=20000 /.test(e)), 'each line names the budget it was measured at');
  assert.ok(verdict.evidence.every((e) => e.includes(` template=${'c'.repeat(64)} measured=${MEASURED} `)), 'each line names the frozen template and the config measured from it');
});

test('one host per platform: a single host on Node 22 and the development runtime passes', () => {
  const verdict = judge(oneHost(), workload);
  assert.deepEqual(verdict.failures, []);
  assert.equal(verdict.passed, true);
  assert.deepEqual(verdict.evidence.map((e) => e.split(' ', 1)[0]), ['host=host-a', 'host=host-a']);
  for (const runtime of ['v22.23.2', 'v26.5.0']) {
    const missing = judge(oneHost().filter((r) => r.runtime !== runtime), workload);
    assert.equal(missing.passed, false, runtime);
    assert.equal(missing.complete, false, runtime);
    assert.match(missing.failures.join('\n'), /host-a needs a Node 22 and a development runtime run/, runtime);
  }
  // Each host is judged on its own: a second host's failure fails the verdict.
  const samples = completePair();
  samples[3].conditions.cold.candidate[0].elapsedMs = 520;
  assert.match(judge(samples, workload).failures.join('\n'), /^host-b v26\.5\.0: cold max/m);
  assert.equal(judge(samples, workload).passed, false);
});

test('a Codex route is judged against the verified Codex schedule', () => {
  const codex = oneHost().map((r) => ({ ...r, route: { ...r.route, harness: 'codex' }, manifest: { ...r.manifest, harness: 'codex' } }));
  const verdict = judge(codex, workload);
  assert.deepEqual(verdict.failures, []);
  assert.equal(verdict.passed, true);
  assert.ok(verdict.evidence.every((e) => e.includes('codex PreToolUse')));
});

test('the judge refuses incomplete, mismatched or unsound evidence', () => {
  assert.deepEqual(judge([], workload).failures, ['no results']);
  const cases = [
    ['missing sample', /warm.*200/, (s) => s[0].conditions.warm.candidate.pop()],
    ['one runtime per host', /Node 22 and a development runtime/, (s) => s.splice(1, 1)],
    ['different commits', /one candidate commit/, (s) => { s[2].candidate.commit = 'd'.repeat(40); }],
    ['dirty candidate', /uncommitted/, (s) => { s[0].candidate.dirty = true; }],
    ['no measured candidate config', /names no measured candidate config/, (s) => { delete s[2].candidate.measuredConfigSha256; }],
    ['reused host manifest', /manifest is for host-a/, (s) => { s[2].manifest = manifest('host-a'); }],
    ['wrong baseline kind', /native-only.*relays PreToolUse|relays PreToolUse/, (s) => { Object.assign(s[0].manifest, { baselineKind: 'native-only', deployed: null, branches: [s[0].manifest.branches[1]] }); }],
    ['wrong deployed artifact', /deployed package/, (s) => { s[1].deployedDigest = 'a'.repeat(64); }],
    ['serial baseline', /serial.*parallel|parallel/, (s) => { s[0].manifest.schedule = { kind: 'serial', evidence: 'x' }; }],
    ['serialized branches', /overlap/, (s) => { s[0].conditions.warm.baseline[4].branches[1].startedMs = 500; }],
    ['work credited to one side', /replacement map/, (s) => { s[0].workLists.candidate = ['candidate:ops-guard', 'candidate:turn-pause']; }],
    ['unequal fixtures', /fixture/, (s) => { s[3].fixtures.candidate['candidate:familiar'] = '0'.repeat(64); }],
    ['no-subscriber diagnostics absent', /no-subscriber/, (s) => { delete s[0].conditions.noSubscriber; }],
    ['empty candidate started a supervisor', /supervisor/, (s) => { s[0].conditions.noSubscriber.starts.candidate = true; }],
    ['cold mixed with warm', /cold/, (s) => { s[0].conditions.cold.candidate[3].stateDir = s[0].conditions.warm.candidate[0].stateDir; }],
    ['warm samples from fresh state', /warm/, (s) => { s[1].conditions.warm.baseline[9].stateDir = '/s/fresh'; }],
    ['p99 bad despite good p95', /warm p99/, (s) => { s[0].conditions.warm.candidate.forEach((x, i) => { if (i >= 196) x.elapsedMs = 420; }); }],
    ['max bad', /cold max/, (s) => { s[0].conditions.cold.candidate[0].elapsedMs = 520; }],
    ['absolute bound', /concurrent absolute max/, (s) => { s[0].conditions.concurrent.baseline.forEach((x) => { x.elapsedMs = 1800; }); s[0].conditions.concurrent.candidate.forEach((x) => { x.elapsedMs = 2100; }); }],
    ['failed call', /failed/, (s) => { s[0].conditions.cold.baseline[2].ok = false; }],
    ['surviving process', /surviv/, (s) => { s[0].conditions.timeout[1].survivors = ['grandchild 4242']; }],
    ['timeout late', /timeout/, (s) => { s[0].conditions.timeout[0].elapsedMs = 1800; }],
    ['missing command fallback', /fallback|missing/, (s) => { s[0].conditions.missing[0].fallback = true; }],
    ['wrong missing-command failure', /missing/, (s) => { s[0].conditions.missing[1].observed = 'allow'; }],
    ['lost occurrence', /occurrence/, (s) => { s[0].conditions.concurrent.lostOccurrences = 1; }],
    ['candidate failure diagnostic', /diagnostic/, (s) => { s[0].conditions.warm.candidate[0].stderr = 'relay: CONTAINMENT_FAILED: x\n'; }],
    ['supervisor alone tail', /supervisor-alone/, (s) => { s[0].conditions.supervisorAlone[0].combinedMs = 251; }],
    ['pilot results', /pilot/, (s) => { s[0].mode = 'pilot'; }],
    ['speculative start unobserved', /speculative/, (s) => { Object.assign(s[0].conditions.noSubscriber, { speculative: range(200, () => 95) }); s[0].conditions.noSubscriber.starts.speculative = false; }],
    ['unscheduled harness', /scheduling evidence/, (s) => { for (const r of s) { r.route.harness = 'opencode'; r.manifest.harness = 'opencode'; } }],
    ['no harness ancestor check', /harness ancestor/, (s) => { delete s[0].harnessAncestor; }],
    ['hooks borrowed another session', /harness ancestor/, (s) => { s[3].harnessAncestor.resolved = 1; }],
  ];
  for (const [name, message, mutate] of cases) {
    const verdict = failing(mutate);
    assert.equal(verdict.passed, false, name);
    assert.match(verdict.failures.join('\n'), message, name);
  }
});

// The relayed Stop route with the addressed guard declared as candidate-only work: three paired
// invocations, the addition's own work on the candidate, and its per-sample observations.
const ADDITION = 'candidate:addressed-delivery', ADDRESSED_PROGRAM = 'd'.repeat(64);
function stopResult(host, runtime) {
  const r = result(host, runtime);
  r.route = { ...r.route, event: 'Stop' };
  r.manifest = { ...r.manifest, event: 'Stop', candidateOnly: ADDITION, replacementMap: [
    { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
    { invocation: 'claim-guard', baseline: 'claim-guard', candidate: 'candidate:tasks-claim-guard' },
    { invocation: 'harness-state-refresh', baseline: 'turn-pause', candidate: 'candidate:harness-state-refresh' }] };
  r.workLists = { baseline: ['deployed-relay:familiar', 'claim-guard', 'turn-pause'],
    candidate: ['candidate:familiar', 'candidate:tasks-claim-guard', 'candidate:harness-state-refresh', ADDITION] };
  r.fixtures = { baseline: { 'deployed-relay:familiar': SCRIPT, 'claim-guard': SCRIPT, 'turn-pause': SCRIPT },
    candidate: { 'candidate:familiar': SCRIPT, 'candidate:tasks-claim-guard': SCRIPT, 'candidate:harness-state-refresh': SCRIPT, [ADDITION]: ADDRESSED_WORK_SHA256 } };
  r.addition = { invocation: ADDITION, subscriber: 'addressed-delivery', program: '/f/fixture/bin/relay', sha256: ADDRESSED_PROGRAM, work: ADDRESSED_WORK_SHA256 };
  for (const name of ['warm', 'cold', 'concurrent']) {
    for (const s of r.conditions[name].baseline) s.addressedInvocations = 0;
    for (const s of r.conditions[name].candidate) Object.assign(s, { invocations: 4, addressedInvocations: 1 });
  }
  return r;
}
const stopPair = () => ['host-a', 'host-b'].flatMap((host) => ['v22.23.2', 'v26.5.0'].map((runtime) => stopResult(host, runtime)));
const stopFailing = (mutate) => { const samples = stopPair(); mutate(samples); return judge(samples, workload); };

test('a declared addition passes when its own work and one run per candidate sample are in the evidence', () => {
  const verdict = judge(stopPair(), workload);
  assert.deepEqual(verdict.failures, []);
  assert.equal(verdict.passed, true);
  // The control: the unchanged equal-work comparison still passes beside it.
  assert.equal(judge(completePair(), workload).passed, true);
});

test('the judge refuses addition evidence that is absent, doubled, mismatched or on the baseline', () => {
  const cases = [
    [(s) => { delete s[1].addition; }, /candidate-only .* evidence/],
    [(s) => { s[2].addition.work = SCRIPT; }, /candidate-only .* not the addressed stand-in/],
    [(s) => { s[0].fixtures.candidate[ADDITION] = SCRIPT; }, /candidate-only .* not the addressed stand-in/],
    [(s) => { delete s[0].fixtures.candidate[ADDITION]; }, /candidate-only .* not the addressed stand-in/],
    [(s) => { s[3].addition.sha256 = 'e'.repeat(64); }, /addition metadata differs/],
    [(s) => { delete s[3].manifest.candidateOnly; s[3].workLists.candidate.pop(); delete s[3].addition; }, /addition metadata differs/],
    [(s) => { delete s[0].conditions.warm.candidate[4].addressedInvocations; }, /warm candidate sample .* addressed guard 0|warm candidate .*addressed/],
    [(s) => { s[1].conditions.cold.candidate[3].addressedInvocations = 0; }, /cold candidate .*addressed/],
    [(s) => { s[1].conditions.concurrent.candidate[9].addressedInvocations = 2; }, /concurrent candidate .*addressed/],
    [(s) => { s[2].conditions.warm.baseline[0].addressedInvocations = 1; }, /warm baseline .*addressed/],
    [(s) => { delete s[2].conditions.cold.baseline[0].addressedInvocations; }, /cold baseline .*addressed/],
    [(s) => { s[0].fixtures.candidate['candidate:tasks-claim-guard'] = 'e'.repeat(64); }, /claim-guard runs different fixture work/],
    [(s) => { s[0].workLists.candidate.push(ADDITION); }, /candidate work does not match/],
  ];
  for (const [mutate, pattern] of cases) {
    const verdict = stopFailing(mutate);
    assert.equal(verdict.passed, false, String(pattern));
    assert.match(verdict.failures.join('\n'), pattern);
  }
  // The extra guard's overhead is charged to the candidate against the unchanged gates.
  const slow = stopFailing((s) => { for (const x of s[0].conditions.warm.candidate) x.elapsedMs = 100 + q.conditions.warm.bounds.p95DeltaMs + 1; });
  assert.match(slow.failures.join('\n'), /warm p95 delta 101\.0 > 100 ms/);
  const incomplete = stopFailing((s) => { s.pop(); });
  assert.equal(incomplete.complete, false);
  assert.match(incomplete.failures.join('\n'), /host-b needs a Node 22 and a development runtime run/);
});

// A PreToolUse route whose declared addition dispatch presents itself: no program runs for it, and each reply shows
// the notice it carried.
const CONTEXT = 'candidate:addressed-context', SKIPPED = 'ADDRESSED_DELIVERY_SKIPPED: claude-code:qualification empty\n';
function presentedResult(host, runtime) {
  const r = result(host, runtime);
  r.manifest = { ...r.manifest, candidateOnly: CONTEXT };
  r.workLists.candidate = [...r.workLists.candidate, CONTEXT];
  r.addition = { invocation: CONTEXT, subscriber: 'addressed-context', inDispatch: true };
  for (const name of ['warm', 'cold']) for (const s of r.conditions[name].candidate) s.presented = 1;
  // One call of each batch presents the notice the batch shares; the others report that nothing was left.
  r.conditions.concurrent.candidate.forEach((s, i) => Object.assign(s, i % 4 === 2 ? { presented: 1 } : { presented: 0, stderr: SKIPPED }));
  return r;
}

test('a route whose addition dispatch presents passes only when every call shows its own notice', () => {
  const judged = (mutate = () => {}) => { const samples = ['v22.23.2', 'v26.5.0'].map((runtime) => presentedResult('host-a', runtime)); mutate(samples); return judge(samples, workload); };
  assert.deepEqual(judged().failures, []);
  assert.equal(judged().passed, true);
  const cases = [
    [([r]) => { delete r.addition; }, /no evidence that dispatch presented it/],
    [([r]) => { r.addition.inDispatch = false; }, /no evidence that dispatch presented it/],
    [([r]) => { r.fixtures.candidate[CONTEXT] = SCRIPT; }, /credited with fixture work/],
    [([r]) => { r.conditions.warm.candidate[3].presented = 0; }, /1 warm candidate sample\(s\) did not present their notice/],
    [([r]) => { delete r.conditions.cold.candidate[3].presented; }, /1 cold candidate sample\(s\) did not present their notice/],
    [([r]) => { r.conditions.concurrent.candidate[2].presented = 0; }, /1 concurrent batch\(es\) did not present/],
    [([r]) => { r.conditions.concurrent.candidate[0].presented = 1; }, /1 concurrent batch\(es\) did not present/],
    // A notice presented twice in one batch and never in the next is two faults, not an even total.
    [([r]) => { r.conditions.concurrent.candidate[0].presented = 1; r.conditions.concurrent.candidate[6].presented = 0; }, /2 concurrent batch\(es\) did not present/],
    // A call that neither presents nor says none was left may never have looked, so its batch lacks that cost.
    [([r]) => { r.conditions.concurrent.candidate[0].stderr = ''; }, /1 concurrent candidate call\(s\) neither presented the notice nor said none was left/],
    [([r]) => { r.conditions.warm.candidate[0].stderr = SKIPPED; }, /a warm candidate dispatch printed a failure diagnostic/],
    [([r]) => { r.conditions.concurrent.candidate[2].stderr = SKIPPED; }, /a concurrent candidate dispatch printed a failure diagnostic/],
    [([r]) => { r.conditions.concurrent.candidate[0].stderr = `${SKIPPED}HOOK_FAILED: x\n`; }, /a concurrent candidate dispatch printed a failure diagnostic/],
    [([r]) => { r.conditions.concurrent.candidate[0].stderr = 'ADDRESSED_DELIVERY_FAILED: claude-code:q SERVICE_UNAVAILABLE\n'; }, /a concurrent candidate dispatch printed a failure diagnostic/],
  ];
  for (const [mutate, pattern] of cases) assert.match(judged(mutate).failures.join('\n'), pattern);
});

test('results for one matcher case are judged as that case, apart from the route\'s other cases', () => {
  const asked = () => oneHost().map((r) => ({ ...r, route: { ...r.route, case: 'AskUserQuestion' }, manifest: { ...r.manifest, case: 'AskUserQuestion' } }));
  assert.equal(judge(asked(), workload).passed, true);
  const [first, second] = oneHost();
  assert.match(judge([asked()[0], second], workload).failures.join('\n'), /results are for more than one route/);
  assert.match(judge([{ ...first, manifest: { ...first.manifest, case: 'AskUserQuestion' } }, second], workload).failures.join('\n'), /for case none but its manifest times AskUserQuestion/);
});

// Codex SessionStart at the hq cutover: three paired invocations and three declared candidate
// notices with no deployed counterpart, each running the standard fixture work.
const NOTICES = ['candidate:tasks-halt-notice', 'candidate:lore-stale-notice', 'candidate:git-index-repair'];
function startResult(host, runtime) {
  const r = result(host, runtime);
  r.route = { ...r.route, harness: 'codex', event: 'SessionStart' };
  r.manifest = { ...r.manifest, harness: 'codex', event: 'SessionStart', inventory: { relayedEvents: ['SessionStart'] }, candidateNotices: NOTICES, replacementMap: [
    { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
    { invocation: 'ops-guard', baseline: 'deployed-relay:ops-guard', candidate: 'candidate:ops-guard' },
    { invocation: 'claude-profile', baseline: 'turn-pause', candidate: 'candidate:lore-profile-notice' }] };
  r.workLists = { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'],
    candidate: ['candidate:familiar', 'candidate:ops-guard', 'candidate:lore-profile-notice', ...NOTICES] };
  r.fixtures = { baseline: { 'deployed-relay:ops-guard': FIXTURE_WORK_SHA256, 'deployed-relay:familiar': FIXTURE_WORK_SHA256, 'turn-pause': FIXTURE_WORK_SHA256 },
    candidate: Object.fromEntries(r.workLists.candidate.map((name) => [name, FIXTURE_WORK_SHA256])) };
  r.notices = NOTICES.map((invocation) => ({ invocation, subscriber: invocation.slice('candidate:'.length), program: `/f/fixture/bin/relay-fixture-notice`, sha256: 'd'.repeat(64), work: FIXTURE_WORK_SHA256 }));
  for (const name of ['warm', 'cold', 'concurrent']) for (const s of r.conditions[name].candidate) s.invocations = 6;
  return r;
}
const startPair = () => ['host-a'].flatMap((host) => ['v22.23.2', 'v26.5.0'].map((runtime) => startResult(host, runtime)));
const startFailing = (mutate) => { const samples = startPair(); mutate(samples); return judge(samples, workload); };

test('declared candidate notices pass when each ran the standard fixture work in the candidate', () => {
  assert.deepEqual(judge(startPair(), workload).failures, []);
  const cases = [
    [(s) => { delete s[1].notices; }, /candidate notice candidate:tasks-halt-notice has no selected program evidence/],
    [(s) => { s[0].notices.pop(); }, /candidate notice candidate:git-index-repair has no selected program evidence/],
    [(s) => { s[0].notices[1].work = SCRIPT; }, /candidate notice candidate:lore-stale-notice ran work that is not the standard fixture work/],
    [(s) => { s[1].fixtures.candidate[NOTICES[2]] = SCRIPT; }, /candidate notice candidate:git-index-repair ran work that is not the standard fixture work/],
    [(s) => { s[1].notices[0].sha256 = 'e'.repeat(64); }, /candidate notice metadata differs/],
    [(s) => { s[1].manifest.candidateNotices = NOTICES.slice(0, 2); s[1].workLists.candidate.pop(); s[1].notices.pop(); }, /candidate notice metadata differs/],
    [(s) => { s[0].workLists.candidate.pop(); }, /does not run its declared candidate notice candidate:git-index-repair/],
  ];
  for (const [mutate, pattern] of cases) {
    const verdict = startFailing(mutate);
    assert.equal(verdict.passed, false, String(pattern));
    assert.match(verdict.failures.join('\n'), pattern);
  }
  // The added notices' cost is charged to the candidate against the unchanged gates.
  const slow = startFailing((s) => { for (const x of s[0].conditions.warm.candidate) x.elapsedMs = 100 + q.conditions.warm.bounds.p95DeltaMs + 1; });
  assert.match(slow.failures.join('\n'), /warm p95 delta 101\.0 > 100 ms/);
});

test('the native-only comparator for a newly transported route needs no deployed relay', () => {
  const samples = completePair();
  for (const r of samples) {
    Object.assign(r.manifest, { baselineKind: 'native-only', deployed: null, inventory: { relayedEvents: ['Stop'] },
      branches: [{ name: 'turn-pause', role: 'native', migrates: true, argv: ['/bin/sh', '-c', 'y'] }],
      replacementMap: [{ invocation: 'turn-pause', baseline: 'turn-pause', candidate: 'candidate:turn-pause' }] });
    r.deployedDigest = null;
    r.workLists = { baseline: ['turn-pause'], candidate: ['candidate:turn-pause'] };
    r.fixtures = { baseline: { 'turn-pause': SCRIPT }, candidate: { 'candidate:turn-pause': SCRIPT } };
    for (const s of [...r.conditions.warm.baseline, ...r.conditions.cold.baseline, ...r.conditions.concurrent.baseline]) s.branches = [s.branches[1]];
    delete r.conditions.noSubscriber.deployed;
  }
  assert.deepEqual(judge(samples, workload).failures, []);
});

test('the qualification scripts import without an entry script path', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const name of ['judge.mjs', 'run.mjs']) {
    const url = new URL(`../../../scripts/hook-qualification/${name}`, import.meta.url).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/' } });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    // A positional argument that names no file becomes argv[1]; it is not the entry either.
    for (const missing of ['no-such-entry', 'package.json/under-a-file']) {
      const argued = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`, missing], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/' } });
      assert.equal(argued.status, 0, `${name} ${missing}: ${argued.stderr}`);
    }
  }
});

// Node resolves symlinks in the entry module's URL but not in process.argv[1]; a script reached
// through a linked directory (a checkout's .worktrees link) must still run, never exit 0 unrun.
test('the qualification scripts run when invoked through a symlinked path', async () => {
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'relay-linked-'));
  try {
    const linked = join(dir, 'scripts');
    symlinkSync(fileURLToPath(new URL('../../../scripts/hook-qualification', import.meta.url)), linked);
    const env = { PATH: '/usr/bin:/bin', HOME: dir };
    for (const flags of [[], ['--preserve-symlinks-main']]) {
      const judged = spawnSync(process.execPath, [...flags, join(linked, 'judge.mjs'), join(dir, 'absent.json')], { encoding: 'utf8', env });
      assert.notEqual(judged.status, 0, 'a judge that never ran must not report a pass');
      assert.match(judged.stderr, /absent\.json/);
      const ran = spawnSync(process.execPath, [...flags, join(linked, 'run.mjs')], { encoding: 'utf8', env });
      assert.equal(ran.status, 2, `${flags}: ${ran.stderr}`);
      assert.match(ran.stderr, /--output DIR is required/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A route process is plain node, whose /proc comm names no harness (Node 24 and later rename the
// main thread at startup); a route that did not name itself for its harness left its hooks without a
// session or, under a real harness session, borrowing that outer session silently. Its command line
// stays its own, so command-line views show the runner rather than a harness session.
test('a route names itself for its harness on every runtime, so its hooks resolve the route process', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'relay-harness-'));
  try {
    const run = new URL('../../../scripts/hook-qualification/run.mjs', import.meta.url).href, candidate = fileURLToPath(new URL('../../..', import.meta.url));
    const script = `const { readFileSync } = await import('node:fs');
const { becomeHarness, hookSessionPid } = await import(${JSON.stringify(run)});
const before = readFileSync('/proc/self/cmdline');
becomeHarness('claude-code');
process.stdout.write(JSON.stringify({ pid: process.pid, comm: readFileSync('/proc/self/comm', 'utf8').trim(), cmdlineKept: before.equals(readFileSync('/proc/self/cmdline')),
  resolved: hookSessionPid({ candidate: ${JSON.stringify(candidate)}, harness: 'claude-code' }) }));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    const { pid, comm, cmdlineKept, resolved } = JSON.parse(r.stdout);
    assert.equal(comm, 'claude');
    assert.equal(cmdlineKept, true, 'the route keeps its own command line');
    assert.equal(resolved, pid, `on ${process.version} hooks resolved session ${resolved}, not the route process ${pid}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a route refuses when its hooks would resolve no session or another one', async () => {
  const { assertHarnessAncestor } = await import('../../../scripts/hook-qualification/run.mjs');
  assert.doesNotThrow(() => assertHarnessAncestor(41, 41));
  assert.throws(() => assertHarnessAncestor(null, 41), /hooks would resolve session none, not this route's fake harness process 41/);
  assert.throws(() => assertHarnessAncestor(7, 41), /hooks would resolve session 7, not this route's fake harness process 41/);
});

// agy (plan Task 9): on agy Stop the failure conditions replace the guard, chosen by role, and
// expect relay's fail-open reply; every other route keeps replacing its first subscriber.
const runApi = await import('../../../scripts/hook-qualification/run.mjs');
const { adapterFor } = await import('../../../src/adapters/index.js');
const roleOf = (name, role) => ({ name, role, ...(role === 'observer' ? { registry: 'snapshot' } : {}), argv: [`relay-fixture-${role}`], timeoutMs: 1000 });

test('on agy Stop the failure target is the one guard wherever it sits, and a Stop with no guard or two is refused', () => {
  const { failureTarget } = runApi;
  const observer = roleOf('familiar', 'observer'), guard = roleOf('claim-guard', 'guard');
  assert.equal(failureTarget({ harness: 'agy', event: 'Stop', subscribers: [observer, guard] }), 1, 'the observer first and the guard second: the guard');
  assert.equal(failureTarget({ harness: 'agy', event: 'Stop', subscribers: [guard, observer] }), 0);
  for (const [name, subscribers, pattern] of [
    ['no guard', [observer], /agy Stop: the failure conditions replace the one subscriber with role guard; the candidate config has none/],
    ['no subscriber', [], /agy Stop: .*has none/],
    ['two guards', [observer, guard, roleOf('second', 'guard')], /agy Stop: .*has 2 \(claim-guard, second\)/],
  ]) assert.throws(() => failureTarget({ harness: 'agy', event: 'Stop', subscribers }), { code: 'QUALIFICATION_INPUT', message: pattern }, name);
  // agy SessionStart, Claude Code and Codex keep the first subscriber, guard or not.
  assert.equal(failureTarget({ harness: 'agy', event: 'SessionStart', subscribers: [observer, roleOf('lore', 'notice'), roleOf('mindful', 'notice')] }), 0);
  for (const harness of ['claude-code', 'codex']) for (const event of ['Stop', 'SessionStart', 'PreToolUse:Bash']) {
    assert.equal(failureTarget({ harness, event, subscribers: [observer, guard, roleOf('second', 'guard')] }), 0, `${harness} ${event}`);
    assert.equal(failureTarget({ harness, event, subscribers: [observer] }), 0, `${harness} ${event} without a guard`);
  }
});

test('agy Stop expects the fail-open reply under the failure conditions and a continue reply is a failure', () => {
  const { failureExpectation, failureReplyKind } = runApi;
  const agy = adapterFor('agy');
  assert.equal(failureExpectation({ harness: 'agy', event: 'Stop', role: 'guard', refusable: true }), 'fail-open');
  // agy SessionStart keeps the existing expectation: a failing observer still lets the reply through.
  assert.equal(failureExpectation({ harness: 'agy', event: 'SessionStart', role: 'observer', refusable: false }), 'allow');
  assert.equal(failureExpectation({ harness: 'claude-code', event: 'Stop', role: 'guard', refusable: true }), 'refusal');
  assert.equal(failureExpectation({ harness: 'codex', event: 'Stop', role: 'observer', refusable: true }), 'allow');
  const kind = (event, { stdout, stderr, exitCode }) => failureReplyKind({ adapter: agy, harness: 'agy', event, stdout, stderr, exit: exitCode });
  const diagnostic = 'relay: EXECUTABLE_NOT_FOUND: relay-qualification-missing\n';
  assert.equal(kind('Stop', { stdout: '', stderr: diagnostic, exitCode: 0 }), 'fail-open');
  const resumed = agy.encodeReply('Stop', { decision: 'deny', reason: 'relay refused: EXECUTABLE_NOT_FOUND: relay-qualification-missing' });
  assert.match(resumed.stdout, /"decision":"continue"/);
  assert.equal(kind('Stop', resumed), 'refusal', 'a continue reply is a refusal, never the fail-open reply');
  assert.notEqual(kind('Stop', resumed), failureExpectation({ harness: 'agy', event: 'Stop', role: 'guard', refusable: true }));
  assert.equal(kind('Stop', { stdout: '', stderr: '', exitCode: 0 }), 'allow', 'no diagnostic is not the fail-open reply');
  assert.equal(kind('Stop', { stdout: '', stderr: diagnostic, exitCode: 1 }), 'other');
  // The existing classification elsewhere is unchanged: a Claude Code Stop refusal, and an agy SessionStart context reply.
  const claude = adapterFor('claude-code'), block = claude.encodeReply('Stop', { decision: 'deny', reason: 'relay refused' });
  assert.equal(failureReplyKind({ adapter: claude, harness: 'claude-code', event: 'Stop', stdout: block.stdout, stderr: block.stderr, exit: block.exitCode }), 'refusal');
  assert.equal(failureReplyKind({ adapter: claude, harness: 'claude-code', event: 'Stop', stdout: '', stderr: diagnostic, exit: 0 }), 'allow');
  assert.equal(kind('SessionStart', agy.encodeReply('SessionStart', { decision: 'allow', context: 'n' })), 'allow');
});

test('an agy result whose failure condition continued the turn is judged unhealthy', () => {
  // agy runs one event's hooks in order, so its baseline branches never overlap.
  const inOrder = (s) => { let at = 0; for (const b of s.branches) { b.startedMs = at; at += b.elapsedMs; } };
  const agyResults = (kind = 'serial') => oneHost().map((r) => {
    Object.assign(r.route, { harness: 'agy', event: 'Stop' });
    Object.assign(r.manifest, { harness: 'agy', event: 'Stop', schedule: { kind, evidence: 'agy schedule probe' } });
    for (const name of ['warm', 'cold', 'concurrent']) for (const s of r.conditions[name].baseline) inOrder(s);
    for (const s of r.conditions.missing) Object.assign(s, { expected: 'fail-open', observed: 'fail-open' });
    for (const s of r.conditions.timeout) Object.assign(s, { expected: 'fail-open', observed: 'fail-open' });
    return r;
  });
  assert.deepEqual(judge(agyResults(), workload).failures, []);
  assert.match(judge(agyResults('parallel'), workload).failures.join('\n'), /the baseline is scheduled parallel; agy runs matching hooks serial/);
  // Every sample of every condition is held to the declared order, a single early start included.
  for (const name of ['warm', 'cold', 'concurrent']) {
    const early = agyResults(), [first, second] = early[1].conditions[name].baseline.at(-1).branches;
    second.startedMs = first.startedMs + first.elapsedMs - 0.5;
    assert.match(judge(early, workload).failures.join('\n'), new RegExp(`${name} baseline branches overlapped; a serial event ran in parallel`));
  }
  const untimed = agyResults(); delete untimed[0].conditions.warm.baseline[0].branches;
  assert.match(judge(untimed, workload).failures.join('\n'), /warm baseline branches overlapped/);
  const continued = agyResults(); continued[0].conditions.missing[0].observed = 'refusal';
  assert.match(judge(continued, workload).failures.join('\n'), /missing first command did not fail as its role requires/);
  const timedOut = agyResults(); Object.assign(timedOut[1].conditions.timeout[0], { observed: 'refusal', ok: false });
  assert.equal(judge(timedOut, workload).passed, false);
});

test('an agy timed input runs in the fixture working directory, and other harnesses\' inputs are unchanged', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { buildTimedInput } = runApi;
  const { normalizeHookEvent } = await import('../../../src/adapters/hook-event.js');
  const templatesUrl = new URL('../../../scripts/hook-qualification/agy-route-templates.json', import.meta.url);
  const templateSha = () => createHash('sha256').update(readFileSync(templatesUrl)).digest('hex');
  const before = templateSha(), templates = JSON.parse(readFileSync(templatesUrl, 'utf8'));
  const fixture = mkdtempSync(join(tmpdir(), 'relay-agy-input-'));
  try {
    mkdirSync(join(fixture, 'cwd'));
    for (const manifest of templates.manifests) {
      const frozen = structuredClone(manifest);
      const built = buildTimedInput(manifest, { fixture, payloadBytes: q.payloadBytes });
      const input = JSON.parse(built.input);
      assert.equal(built.cwd, join(fixture, 'cwd'), manifest.event);
      assert.deepEqual(input.workspacePaths, [join(fixture, 'cwd')], `${manifest.event}: the run's existing fixture directory`);
      assert.equal(normalizeHookEvent('agy', manifest.event, built.input, { invokingCwd: '/invoking' }).cwd, join(fixture, 'cwd'), `${manifest.event}: relay decodes the fixture directory`);
      assert.equal(Buffer.byteLength(built.input), q.payloadBytes, `${manifest.event}: still padded to the workload size`);
      assert.deepEqual(manifest, frozen, `${manifest.event}: the template manifest is not changed`);
    }
    assert.equal(templateSha(), before, 'the route templates are unchanged');
    // Claude Code and Codex inputs are byte for byte what they were, a workspacePaths field included.
    const payload = { session_id: 's', hook_event_name: 'Stop', workspacePaths: ['/work/project'] };
    for (const harness of ['claude-code', 'codex']) {
      assert.equal(buildTimedInput({ harness, payload }, { fixture, payloadBytes: q.payloadBytes }).input, JSON.stringify({ cwd: join(fixture, 'cwd'), ...payload }), harness);
      const padded = buildTimedInput({ harness, payload, padField: ['hook_event_name'] }, { fixture, payloadBytes: 200 });
      assert.equal(padded.input, JSON.stringify({ cwd: join(fixture, 'cwd'), ...payload, hook_event_name: 'x'.repeat(padded.paddedBytes) }), `${harness} padded`);
      assert.equal(buildTimedInput({ harness, payload: { ...payload, cwd: '/chosen' } }, { fixture, payloadBytes: 1 }).input, JSON.stringify({ cwd: '/chosen', ...payload }), `${harness} explicit cwd`);
    }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

// Schema-2 HookQualification: build results keyed by relay commit, composition digest and
// platform; contract blocks keyed by harness version and session mode, each cell an observation.
const qualificationApi = await import('../../../src/install/qualification.js');
const { parseQualification, qualifyInstall, qualifyBinding, mergeQualification, compareVersions } = qualificationApi;
const helpers = await import('../../fixtures/qualification.js');
const { DIGEST, qualificationFor, contractBlock } = helpers;
const clone = (value) => JSON.parse(JSON.stringify(value));
const STOP = { event: 'Stop', role: 'guard', outerMs: 600000 };
const NOTICE = { event: 'SessionStart', role: 'notice', outerMs: 600000, contextLimit: 10000 };
const OBSERVER = { event: 'UserPromptSubmit', role: 'observer', outerMs: 600000 };

test('a schema-2 record is strict about its build entries, contract blocks and cells', () => {
  const record = qualificationFor({ harness: 'claude-code', version: '2.1.335', routes: [STOP, NOTICE] });
  const parsed = parseQualification(JSON.stringify(record));
  assert.equal(parsed.schema, 2);
  assert.equal(parsed.contract[0].routes[0].retryFlag.status, 'passed');
  assert.equal(parsed.contract[0].routes[1].retryFlag.status, 'not-applicable', 'retry is exempt off Stop');
  const bad = (mutate) => { const value = clone(record); mutate(value, value.build[0], value.build[0].routes[0], value.contract[0], value.contract[0].routes[0]); return JSON.stringify(value); };
  for (const [name, text] of [
    ['not JSON', '{'],
    ['unknown schema', bad((d) => { d.schema = 3; })],
    ['unknown field', bad((d) => { d.extra = true; })],
    ['harness', bad((d) => { d.harness = 'pi'; })],
    ['short build commit', bad((_, b) => { b.relayCommit = 'abc1234'; })],
    ['digest', bad((_, b) => { b.configDigest = 'x'; })],
    ['build platform', bad((_, b) => { b.platform = ''; })],
    ['build field', bad((_, b) => { b.version = '2.1.335'; })],
    ['build route event', bad((_, __, r) => { r.event = 'Nope'; })],
    ['build route role', bad((_, __, r) => { r.role = 'writer'; })],
    ['build outerMs', bad((_, __, r) => { r.outerMs = 1500; })],
    ['build cases', bad((_, __, r) => { r.cases = ['all', 'all']; })],
    ['passed latency without cases', bad((_, __, r) => { r.cases = []; })],
    ['contract check on a build route', bad((_, __, r) => { r.decode = r.failure; })],
    ['missing build check', bad((_, __, r) => { delete r.cleanup; })],
    ['policy not-applicable on a guard', bad((_, __, r) => { r.policyEquivalence = { status: 'not-applicable', evidence: [] }; })],
    ['duplicate build route', bad((_, b) => { b.routes.push(b.routes[0]); })],
    ['contract version', bad((_, __, ___, c) => { c.version = 'v2.1'; })],
    ['contract version leading zero', bad((_, __, ___, c) => { c.version = '2.01.3'; })],
    ['contract mode', bad((_, __, ___, c) => { c.sessionMode = ''; })],
    ['contract commit', bad((_, __, ___, c) => { c.relayCommit = 'abc'; })],
    ['contract field', bad((_, __, ___, c) => { c.configDigest = DIGEST; })],
    ['missing contract check', bad((_, __, ___, ____, r) => { delete r.selection; })],
    ['build check on a contract route', bad((_, __, ___, ____, r) => { r.latency = clone(r.decode); })],
    ['cell without at', bad((_, __, ___, ____, r) => { delete r.decode.at; })],
    ['cell at not a time', bad((_, __, ___, ____, r) => { r.decode.at = 'yesterday'; })],
    ['cell at not UTC', bad((_, __, ___, ____, r) => { r.decode.at = '2026-12-03T11:36:00+01:00'; })],
    ['passed selection without cases', bad((_, __, ___, ____, r) => { r.cases = []; })],
    ['retry not-applicable rule broken', bad((d) => { d.contract[0].routes[1].retryFlag = { status: 'passed', at: '2026-12-01', evidence: ['x'] }; })],
    ['contextLimit', bad((_, __, ___, ____, r) => { r.contextLimit = 0; })],
    ['duplicate contract route', bad((_, __, ___, c) => { c.routes.push(c.routes[0]); })],
    ['duplicate contract block', bad((d) => { d.contract.push(d.contract[0]); })],
  ]) assert.throws(() => parseQualification(text), { code: 'INVALID_QUALIFICATION' }, name);
});

test('a schema-1 record is refused with its migration, never read', () => {
  const schema1 = { schema: 1, harness: 'claude-code', version: '2.1.331', sessionMode: 'interactive', platform: 'linux', relayCommit: COMMIT, configDigest: DIGEST, rows: [] };
  assert.throws(() => parseQualification(JSON.stringify(schema1)), { code: 'INVALID_QUALIFICATION', message: /schema 1 is no longer read.*schema 2.*build.*contract/ });
});

test('every cell status has its own evidence rule; failed is retired and carried is never stored', () => {
  const record = qualificationFor({ harness: 'claude-code', version: '2.1.335', routes: [STOP] });
  const withCell = (where, check, cell) => { const value = clone(record); value[where][0].routes[0][check] = cell; return JSON.stringify(value); };
  const at = '2026-12-03T11:36:00Z';
  for (const status of ['passed', 'drift', 'unknown', 'not-applicable']) {
    const cell = status === 'not-applicable' ? { status, at, evidence: [] } : { status, at, evidence: [`decode ${status}`] };
    assert.equal(parseQualification(withCell('contract', 'decode', cell)).contract[0].routes[0].decode.status, status, status);
  }
  assert.equal(parseQualification(withCell('contract', 'decode', { status: 'unknown', at, evidence: ['not run'], owner: 'relay-123abc' })).contract[0].routes[0].decode.owner, 'relay-123abc');
  for (const status of ['unknown', 'unavailable', 'unsupported']) {
    assert.equal(parseQualification(withCell('build', 'cleanup', { status, evidence: ['why'], owner: 'relay-123abc' })).build[0].routes[0].cleanup.status, status, status);
    assert.throws(() => parseQualification(withCell('build', 'cleanup', { status, evidence: ['why'] })), { code: 'INVALID_QUALIFICATION' }, `${status} without owner`);
  }
  for (const [name, text] of [
    ['contract failed', withCell('contract', 'decode', { status: 'failed', at, evidence: ['x'] })],
    ['build failed', withCell('build', 'cleanup', { status: 'failed', evidence: ['x'], owner: 'relay-123abc' })],
    ['drift on a build check', withCell('build', 'cleanup', { status: 'drift', evidence: ['x'], owner: 'relay-123abc' })],
    ['unavailable on a contract check', withCell('contract', 'decode', { status: 'unavailable', at, evidence: ['x'] })],
    ['stored carried status', withCell('contract', 'decode', { status: 'carried', at, evidence: ['x'] })],
    ['stored carried provenance', withCell('contract', 'decode', { status: 'passed', at, evidence: ['x'], provenance: 'carried', from: { version: '2.1.331', at } })],
    ['passed without evidence', withCell('contract', 'decode', { status: 'passed', at, evidence: [] })],
    ['drift without evidence', withCell('contract', 'decode', { status: 'drift', at, evidence: [] })],
    ['owner shape', withCell('contract', 'decode', { status: 'unknown', at, evidence: ['x'], owner: 'someone' })],
  ]) assert.throws(() => parseQualification(text), { code: 'INVALID_QUALIFICATION' }, name);
});

test('latency belongs to a composition: an entry that names none records it not-applicable, with or without evidence', () => {
  const ROUTE = { event: 'UserPromptSubmit', role: 'observer', outerMs: 600000 };
  const entry = (configDigest, latency, cases = []) => { const value = qualificationFor({ harness: 'claude-code', version: '2.1.335', routes: [ROUTE] });
    Object.assign(value.build[0], { configDigest }); Object.assign(value.build[0].routes[0], { cases, latency }); return JSON.stringify(value); };
  const kept = { status: 'not-applicable', evidence: ['host=host-a outerMs=20000 warm p95 delta 1.0 ms at another commit, kept as history'] };
  assert.equal(parseQualification(entry(null, kept)).build[0].routes[0].latency.status, 'not-applicable');
  assert.equal(parseQualification(entry(null, { status: 'not-applicable', evidence: [] })).build[0].routes[0].latency.evidence.length, 0);
  assert.throws(() => parseQualification(entry(null, { status: 'unknown', evidence: ['not measured'], owner: 'relay-123abc' })),
    { code: 'INVALID_QUALIFICATION', message: /latency must be not-applicable for an entry that names no composition/ });
  assert.throws(() => parseQualification(entry(null, { status: 'passed', evidence: ['host=host-a outerMs=20000 measured'] }, ['all'])),
    { code: 'INVALID_QUALIFICATION', message: /names no composition/ });
  assert.throws(() => parseQualification(entry(DIGEST, kept)), { code: 'INVALID_QUALIFICATION', message: /latency cannot be not-applicable/ }, 'a named composition still owes latency');
});

test('harness versions order numerically, segment by segment', () => {
  assert.equal(compareVersions('2.1.335', '2.1.40') > 0, true, '335 is later than 40, unlike string order');
  assert.equal(compareVersions('0.172.0', '0.168.0') > 0, true);
  assert.equal(compareVersions('2.1.335', '2.1.335'), 0);
  assert.equal(compareVersions('2.1', '2.1.0'), 0);
  assert.equal(compareVersions('2.2.0', '2.10.0') < 0, true);
  assert.equal(compareVersions('10.0.0', '9.99.99') > 0, true);
  assert.throws(() => compareVersions('2.1.335-beta', '2.1.335'), { code: 'INVALID_QUALIFICATION' });
});

// Admission (Task 2): one installation target; each test perturbs a fresh record.
const target = (over = {}) => ({ harness: 'claude-code', version: '2.1.335', mode: 'interactive', platform: process.platform, relayCommit: COMMIT, configDigest: DIGEST, ...over });
const record = (routes, over = {}) => qualificationFor({ harness: 'claude-code', version: '2.1.335', routes, ...over });
const admit = (value, route, over = {}, observations = []) => qualifyBinding(mergeQualification(parseQualification(JSON.stringify(value)), observations), route, target(over));
const routeIn = (value, event, role = undefined) => value.contract[0].routes.find((r) => r.event === event && (role === undefined || r.role === role));
const buildIn = (value, event) => value.build[0].routes.find((r) => r.event === event);

test('latency is filled only from a build entry with this relay commit, digest and platform, at most this budget', () => {
  assert.equal(admit(record([STOP]), STOP).outerMs, 600000);
  for (const [field, over] of [['relayCommit', { relayCommit: 'c'.repeat(40) }], ['configDigest', { configDigest: 'd'.repeat(64) }], ['platform', { platform: 'darwin-other' }]]) {
    assert.throws(() => admit(record([STOP]), STOP, over), { code: 'UNQUALIFIED_ROUTE', message: new RegExp(field) }, field);
  }
  const larger = record([STOP]); buildIn(larger, 'Stop').outerMs = 900000;
  assert.throws(() => admit(larger, STOP), { code: 'UNQUALIFIED_ROUTE', message: /no build result.*Stop.*guard.*600000/ }, 'an entry for a larger budget never fills a smaller binding');
  const lines = (evidence) => { const value = record([STOP]); buildIn(value, 'Stop').latency.evidence = evidence; return value; };
  assert.equal(admit(lines(['host=host-a outerMs=20000 warm p95 delta 1.0 ms']), STOP).event, 'Stop', 'one passed host line is enough');
  assert.throws(() => admit(lines(['measured somewhere']), STOP), { code: 'UNQUALIFIED_ROUTE', message: /host=NAME/ });
  assert.throws(() => admit(lines(['host=host-a p95 ok']), STOP), { code: 'UNQUALIFIED_ROUTE', message: /outerMs=N/ });
  assert.throws(() => admit(lines(['host=host-a outerMs=900000 ok']), STOP), { code: 'UNQUALIFIED_ROUTE', message: /outerMs=900000.*600000/ });
});

test('a sibling event\'s latency entry never fills a cell', () => {
  const value = record([STOP, OBSERVER]);
  value.build[0].routes = value.build[0].routes.filter((r) => r.event !== 'UserPromptSubmit');
  value.build[0].routes.push({ ...clone(buildIn(value, 'Stop')), role: 'observer' });
  assert.throws(() => admit(value, OBSERVER), { code: 'UNQUALIFIED_ROUTE', message: /no build result \(claude-code,UserPromptSubmit,observer,600000\)/ });
  value.build[0].routes.push({ ...clone(buildIn(value, 'Stop')), event: 'UserPromptSubmit', role: 'guard' });
  assert.throws(() => admit(value, OBSERVER), { code: 'UNQUALIFIED_ROUTE', message: /no build result/ }, 'nor another role\'s');
});

test('an uncovered AskUserQuestion case leaves PreToolUse unqualified', () => {
  const pre = { event: 'PreToolUse', role: 'observer', outerMs: 600000, cases: ['AskUserQuestion', 'other'] };
  const value = record([pre]);
  assert.equal(admit(value, pre).event, 'PreToolUse');
  buildIn(value, 'PreToolUse').cases = ['other'];
  assert.throws(() => admit(value, pre), { code: 'UNQUALIFIED_ROUTE', message: /latency covers cases \[other\], not AskUserQuestion/ });
  routeIn(value, 'PreToolUse').cases = ['other'];
  assert.equal(admit(value, pre).event, 'PreToolUse', 'the binding\'s cases at this version and mode come from its selection cell');
});

test('in one block a drifted notice is refused, its passing sibling admitted, and an unknown third route carries', () => {
  const v1 = '2.1.331', v2 = '2.1.335', routes = [NOTICE, OBSERVER, { event: 'SessionEnd', role: 'observer', outerMs: 60000 }];
  const value = record(routes, { version: v1, at: '2026-11-24T10:00:00Z' });
  value.contract.push(contractBlock({ harness: 'claude-code', version: v2, routes, at: '2026-12-03T11:36:00Z' }));
  const latest = value.contract[1];
  routeIn({ contract: [latest] }, 'SessionStart').liveDelivery = { status: 'drift', at: '2026-12-03T11:25:00Z', evidence: ['notice context missing from the model request'] };
  routeIn({ contract: [latest] }, 'SessionEnd').liveDelivery = { status: 'unknown', at: '2026-12-03T11:25:00Z', evidence: ['the session ended before the hook started'], owner: 'relay-123abc' };
  assert.throws(() => admit(value, NOTICE), { code: 'UNQUALIFIED_ROUTE', message: /SessionStart.*liveDelivery drifted at 2\.1\.335 \(2026-12-03T11:25:00Z\): notice context missing from the model request/ });
  const sibling = admit(value, OBSERVER);
  assert.deepEqual(sibling.checks.liveDelivery, { status: 'passed', provenance: 'observed', from: { version: v2, at: '2026-12-03T11:36:00Z' } });
  const third = admit(value, routes[2]);
  assert.deepEqual(third.checks.liveDelivery, { status: 'passed', provenance: 'carried', from: { version: v1, at: '2026-11-24T10:00:00Z' } });
  assert.equal(third.checks.decode.provenance, 'observed');
});

test('a host unknown does not erase a committed passed at the same version', () => {
  const value = record([OBSERVER]);
  const rerun = contractBlock({ harness: 'claude-code', version: '2.1.335', routes: [OBSERVER], at: '2026-12-05T00:00:00Z' });
  rerun.routes[0].decode = { status: 'unknown', at: '2026-12-05T00:00:00Z', evidence: ['the rerun could not start the harness'] };
  assert.deepEqual(admit(value, OBSERVER, {}, [rerun]).checks.decode, { status: 'passed', provenance: 'observed', from: { version: '2.1.335', at: helpers.AT } });
  const fixed = contractBlock({ harness: 'claude-code', version: '2.1.335', routes: [OBSERVER], at: '2026-12-06T00:00:00Z' });
  fixed.routes[0].decode = { status: 'drift', at: '2026-12-06T00:00:00Z', evidence: ['a later conclusive observation replaces it'] };
  assert.throws(() => admit(value, OBSERVER, {}, [rerun, fixed]), { code: 'UNQUALIFIED_ROUTE', message: /decode drifted at 2\.1\.335/ });
});

test('passed at V1, drift at V2 in the host store, then an unknown rerun at V2: install at V2 still refuses', () => {
  const value = record([OBSERVER], { version: '2.1.334' });
  const drift = contractBlock({ harness: 'claude-code', version: '2.1.335', routes: [OBSERVER], at: '2026-12-04T00:00:00Z' });
  drift.routes[0].selection = { status: 'drift', at: '2026-12-04T00:00:00Z', evidence: ['an unexpected entry fired for case all'] };
  const rerun = contractBlock({ harness: 'claude-code', version: '2.1.335', routes: [OBSERVER], at: '2026-12-05T00:00:00Z' });
  rerun.routes[0].selection = { status: 'unknown', at: '2026-12-05T00:00:00Z', evidence: ['the rerun timed out'] };
  assert.equal(admit(value, OBSERVER, { version: '2.1.335' }).checks.selection.provenance, 'carried', 'with no observation V2 carries V1');
  assert.throws(() => admit(value, OBSERVER, { version: '2.1.335' }, [drift, rerun]), { code: 'UNQUALIFIED_ROUTE', message: /selection drifted at 2\.1\.335 \(2026-12-04T00:00:00Z\): an unexpected entry fired/ });
  assert.throws(() => admit(value, OBSERVER, { version: '2.1.336' }, [drift, rerun]), { code: 'UNQUALIFIED_ROUTE', message: /selection drifted at 2\.1\.335/ }, 'drift reached first on the walk down refuses later versions too');
});

test('a check with no conclusive observation at or below the installed version refuses as unknown', () => {
  const value = record([OBSERVER]);
  routeIn(value, 'UserPromptSubmit').outerFailure = { status: 'unknown', at: helpers.AT, evidence: ['outer failure not probed'], owner: 'relay-123abc' };
  assert.throws(() => admit(value, OBSERVER), { code: 'UNQUALIFIED_ROUTE', message: /outerFailure is unknown at 2\.1\.335 interactive.*relay-123abc.*outer failure not probed/ });
  assert.throws(() => admit(record([OBSERVER], { version: '2.1.336' }), OBSERVER), { code: 'UNQUALIFIED_ROUTE', message: /selection is unknown at 2\.1\.335 interactive: no observation at this or an earlier version/ }, 'a later version never carries downward');
  assert.throws(() => admit(record([OBSERVER]), OBSERVER, { mode: 'print' }), { code: 'UNQUALIFIED_ROUTE', message: /unknown at 2\.1\.335 print/ });
});

test('a carried retryFlag on a fail-closed Stop route is refused while its other checks carry', () => {
  const value = record([STOP, OBSERVER], { version: '2.1.334' });
  assert.throws(() => admit(value, STOP), { code: 'UNQUALIFIED_ROUTE', message: /fail-closed Stop route needs retryFlag passed, observed at 2\.1\.335 interactive; it is carried from 2\.1\.334/ });
  const carried = admit(value, OBSERVER);
  assert.equal(carried.checks.decode.provenance, 'carried');
  const result = qualifyInstall({ harness: 'claude-code', subscribers: { schema: 3, searchPath: [], subscribers: [] }, bindings: [{ event: 'UserPromptSubmit', outerMs: 600000 }],
    qualification: parseQualification(JSON.stringify(record([{ ...OBSERVER, role: 'registry' }], { version: '2.1.334' }))), target: target() });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /^route \(claude-code,UserPromptSubmit,registry,600000\) at claude-code 2\.1\.335 interactive is admitted on carried evidence: selection from 2\.1\.334 \(2026-12-01T00:00:00Z\), decode from 2\.1\.334/);
});

test('a fail-closed Stop route whose exact-version retryFlag is not-applicable is refused', () => {
  const value = record([STOP]);
  routeIn(value, 'Stop').retryFlag = { status: 'not-applicable', at: helpers.AT, evidence: ['the mode cannot show a retry'] };
  assert.throws(() => admit(value, STOP), { code: 'UNQUALIFIED_ROUTE', message: /fail-closed Stop route needs retryFlag passed, observed at 2\.1\.335 interactive; it is not-applicable/ });
});

// relay's own failure (a config load failure, say) refuses a Claude Code or Codex Stop whatever
// role runs on it, so every role on such an event needs the exact-version retry proof.
test('an observer-only Stop or SubagentStop route needs retryFlag passed at the exact version too', () => {
  const observer = { ...STOP, role: 'observer' };
  assert.equal(admit(record([observer]), observer).checks.retryFlag.provenance, 'observed', 'an exact-version passed retryFlag admits');
  assert.throws(() => admit(record([observer], { version: '2.1.334' }), observer),
    { code: 'UNQUALIFIED_ROUTE', message: /fail-closed Stop route needs retryFlag passed, observed at 2\.1\.335 interactive; it is carried from 2\.1\.334/ });
  const notApplicable = record([observer]);
  routeIn(notApplicable, 'Stop', 'observer').retryFlag = { status: 'not-applicable', at: helpers.AT, evidence: ['the mode cannot show a retry'] };
  assert.throws(() => admit(notApplicable, observer), { code: 'UNQUALIFIED_ROUTE', message: /fail-closed Stop route needs retryFlag passed.*it is not-applicable/ });
  const registry = { ...STOP, role: 'registry' };
  assert.throws(() => admit(record([registry], { version: '2.1.334' }), registry), { code: 'UNQUALIFIED_ROUTE', message: /fail-closed Stop route.*carried from 2\.1\.334/ }, 'a registry writer too');
  const sub = { event: 'SubagentStop', role: 'observer', outerMs: 600000 };
  const codex = qualificationFor({ harness: 'codex', version: '0.172.0', routes: [sub] });
  const merged = mergeQualification(parseQualification(JSON.stringify(codex)), []);
  assert.throws(() => qualifyBinding(merged, sub, target({ harness: 'codex', version: '0.173.0' })),
    { code: 'UNQUALIFIED_ROUTE', message: /fail-closed SubagentStop route needs retryFlag passed, observed at 0\.173\.0 interactive; it is carried from 0\.172\.0/ });
});

test('a notice takes its native context limit from its delivery observation', () => {
  assert.equal(admit(record([NOTICE]), NOTICE).contextLimit, 10000);
  assert.throws(() => admit(record([{ ...NOTICE, contextLimit: undefined }]), NOTICE), { code: 'UNQUALIFIED_ROUTE', message: /contextLimit/ });
  assert.throws(() => admit(record([{ ...NOTICE, contextLimit: 4000 }]), NOTICE), { code: 'UNQUALIFIED_ROUTE', message: /4000.*10000/ });
  assert.equal(admit(record([OBSERVER]), OBSERVER).contextLimit, null, 'an observer has no context channel');
});

test('routes qualify independently: missing SubagentStop retry proof leaves Stop qualified', () => {
  const routes = [{ event: 'Stop', role: 'guard', outerMs: 600000 }, { event: 'SubagentStop', role: 'guard', outerMs: 600000 }];
  const value = qualificationFor({ harness: 'codex', version: '0.172.0', routes });
  value.contract[0].routes[1].retryFlag = { status: 'unknown', at: helpers.AT, evidence: ['retry after a refused SubagentStop not probed'], owner: 'relay-123abc' };
  const codex = target({ harness: 'codex', version: '0.172.0' });
  const merged = mergeQualification(parseQualification(JSON.stringify(value)), []);
  assert.equal(qualifyBinding(merged, routes[0], codex).event, 'Stop');
  assert.throws(() => qualifyBinding(merged, routes[1], codex), { code: 'UNQUALIFIED_ROUTE', message: /SubagentStop.*retryFlag is unknown/ });
});

test('the judge decides baselineKind per source via inventory.relayedCases and verifies candidateObservers and candidateBranches', () => {
  // Break caught (relay-41a213, review-spec-8 I1): truthful event-wide inventory includes SessionStart, while
  // SessionStart@clear was not relayed and must use native-only with new observer, notices and native branch charged to candidate.
  const notices = ['candidate:tasks-halt-notice', 'candidate:lore-stale-notice', 'candidate:git-index-repair', 'candidate:lore-profile-notice', 'candidate:mindful-capture-notice'];
  const clearResult = (host, runtime) => {
    const r = result(host, runtime);
    r.route = { harness: 'claude-code', event: 'SessionStart', case: 'clear', outerMs: 30000 };
    r.deployedDigest = null;
    r.manifest = {
      schema: 1, host, harness: 'claude-code', version: '2.1.355', mode: 'interactive', event: 'SessionStart', case: 'clear',
      baselineKind: 'native-only',
      settings: { repository: 'hq', commit: '9'.repeat(40), path: 'harnesses/claude/settings.json', blob: '8'.repeat(40) },
      inventory: { relayedEvents: ['SessionStart', 'Stop'], relayedCases: { SessionStart: ['startup', 'resume'] } },
      schedule: { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' },
      branches: [{ name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }],
      candidateBranches: [{ name: 'tasks-notices', role: 'native', settingsEntry: 'tasks', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }],
      candidateObservers: ['candidate:familiar'],
      candidateNotices: notices,
      replacementMap: [],
      candidate: { configSha256: 'c'.repeat(64) },
    };
    r.workLists = { baseline: [], candidate: ['candidate:familiar', ...notices] };
    r.fixtures = { baseline: {}, candidate: { 'candidate:familiar': FIXTURE_WORK_SHA256, ...Object.fromEntries(notices.map((n) => [n, FIXTURE_WORK_SHA256])), 'tasks-notices': FIXTURE_WORK_SHA256 } };
    r.observers = [{ invocation: 'candidate:familiar', subscriber: 'familiar', program: '/f/fixture/bin/relay-fixture-observer', sha256: 'd'.repeat(64), work: FIXTURE_WORK_SHA256 }];
    r.notices = notices.map((invocation) => ({ invocation, subscriber: invocation.slice('candidate:'.length), program: '/f/fixture/bin/relay-fixture-notice', sha256: 'e'.repeat(64), work: FIXTURE_WORK_SHA256 }));
    r.candidateBranches = [{ name: 'tasks-notices', fixture: 'relay-fixture-native', work: FIXTURE_WORK_SHA256 }];
    delete r.conditions.noSubscriber.deployed;
    for (const name of ['warm', 'cold', 'concurrent']) {
      for (const s of r.conditions[name].baseline) { s.branches = [{ name: 'lore-checkout-rules', startedMs: 0, elapsedMs: s.elapsedMs }]; s.statuses = ['exited 0']; s.invocations = 0; }
      for (const s of r.conditions[name].candidate) { s.invocations = 7; }
    }
    return r;
  };
  const pair = () => ['v22.23.2', 'v26.5.0'].map((rt) => clearResult('host-a', rt));
  const pass = judge(pair(), workload);
  assert.deepEqual(pass.failures, []);
  assert.equal(pass.passed, true);
  assert.ok(pass.evidence.every((line) => line.includes('claude-code SessionStart clear') && line.includes('baseline=native-only')));

  for (const [name, mutate, pattern] of [
    ['relayedCases includes clear on native-only', (s) => { s[0].manifest.inventory.relayedCases.SessionStart = ['startup', 'resume', 'clear']; }, /relays SessionStart.*clear.*native-only/],
    ['relayedCases nonempty event missing from relayedEvents', (s) => { s[0].manifest.inventory.relayedEvents = ['Stop']; }, /inventory\.relayedCases/],
    ['missing observer evidence', (s) => { delete s[0].observers; }, /observer metadata differs|candidate observer/],
    ['wrong observer fixture work', (s) => { s[0].observers[0].work = '0'.repeat(64); s[1].observers[0].work = '0'.repeat(64); }, /candidate observer candidate:familiar/],
    ['missing candidateBranch evidence', (s) => { delete s[0].candidateBranches; delete s[1].candidateBranches; }, /candidate native branch tasks-notices/],
    ['wrong candidateBranch fixture work', (s) => { s[0].fixtures.candidate['tasks-notices'] = '0'.repeat(64); }, /candidate native branch tasks-notices/],
  ]) {
    const s = pair();
    mutate(s);
    const v = judge(s, workload);
    assert.equal(v.passed, false, name);
    assert.match(v.failures.join('\n'), pattern, name);
  }
});

test('judge returns three-way verdict, handles 8-core self-load, busy passes, bursts, high load, missing load, and single-runtime classification', () => {
  // 1. Idle pass on 32-core and 8-core (load1 2.20 <= idleMinLoad1 2.60).
  const idle32 = judge(oneHost(), workload);
  assert.equal(idle32.verdict, 'passed');
  assert.equal(idle32.passed, true);
  assert.equal(idle32.inconclusive, false);
  assert.deepEqual(idle32.inconclusiveReasons, []);
  assert.ok(idle32.evidence.every((line) => line.endsWith(' load=idle(maxLoad1=0.40,maxPerCore=0.01)')));

  const idle8Samples = oneHost().map((r) => ({ ...r, cpus: 8, load: idleLoad('2.20') }));
  const idle8 = judge(idle8Samples, workload);
  assert.equal(idle8.verdict, 'passed');
  assert.ok(idle8.evidence.every((line) => line.endsWith(' load=idle(maxLoad1=2.20,maxPerCore=0.28)')));

  // 2. Busy pass within 0.34 / 3.3 (32-core at 8.0, 8-core at 3.2) and qualification admission compatibility.
  const busy32Samples = oneHost().map((r) => ({ ...r, cpus: 32, load: idleLoad('8.00') }));
  const busy32 = judge(busy32Samples, workload);
  assert.equal(busy32.verdict, 'passed');
  assert.equal(busy32.passed, true);
  assert.equal(busy32.inconclusive, false);
  assert.ok(busy32.evidence.every((line) => line.endsWith(' load=busy(maxLoad1=8.00,maxPerCore=0.25)')));
  const busyRecord = record([STOP]);
  buildIn(busyRecord, 'Stop').latency.evidence = busy32.evidence;
  assert.equal(admit(busyRecord, STOP).event, 'Stop', 'qualifyBinding accepts trailing load=busy(...) evidence');

  const busy8Samples = oneHost().map((r) => ({ ...r, cpus: 8, load: idleLoad('3.20') }));
  assert.equal(judge(busy8Samples, workload).verdict, 'passed');

  // 3. Missing cpus, empty load {}, partial load, or unavailable -> no TypeError, load=unknown, inconclusive.
  for (const [label, mutate] of [
    ['missing cpus', (s) => { delete s[0].cpus; }],
    ['empty load', (s) => { s[0].load = {}; }],
    ['partial load', (s) => { delete s[0].load.end; }],
    ['unavailable load', (s) => { s[0].load.warm = 'unavailable'; }],
  ]) {
    const s = oneHost();
    mutate(s);
    const v = judge(s, workload);
    assert.equal(v.verdict, 'inconclusive', label);
    assert.equal(v.passed, false, label);
    assert.equal(v.inconclusive, true, label);
    assert.ok(v.inconclusiveReasons.length > 0, label);
    assert.match(v.evidence[0], / load=unknown$/, label);
  }

  // 4. Single-runtime failures retain inconclusiveReasons even when !complete, and classifySingleRuntime distinguishes all 3 outcomes.
  const singleBusyMiss = oneHost()[0];
  singleBusyMiss.load = idleLoad('6.00');
  singleBusyMiss.conditions.warm.candidate.forEach((x) => { x.elapsedMs = 250; });
  const singleVerdict = judge([singleBusyMiss], workload);
  assert.equal(singleVerdict.complete, false);
  assert.equal(singleVerdict.verdict, 'failed');
  assert.equal(singleVerdict.inconclusive, false);
  assert.ok(singleVerdict.inconclusiveReasons.length > 0);
  const localFindings = singleVerdict.failures.filter((f) => !/Node 22 and a development runtime/.test(f));
  assert.ok(localFindings.some((f) => /contested\/inconclusive/.test(f)), 'single-runtime local findings keep inconclusiveReasons');
  assert.equal(classifySingleRuntime(oneHost()[0], workload), 'passed');
  assert.equal(classifySingleRuntime(busy32Samples[0], workload), 'passed');
  assert.equal(classifySingleRuntime(singleBusyMiss, workload), 'inconclusive');
  const singleIdleMiss = oneHost()[0];
  singleIdleMiss.conditions.warm.candidate.forEach((x) => { x.elapsedMs = 250; });
  assert.equal(classifySingleRuntime(singleIdleMiss, workload), 'failed');

  // 5. Short timer burst at low load1 (1.2 on 32-core, cold baseline p99 - p50 = 150 ms causing miss) -> inconclusive.
  const burst = oneHost();
  burst[0].load = idleLoad('1.20');
  burst[0].conditions.cold.baseline[49].elapsedMs = 300; // p99/max spread 150 ms > 35 ms floor
  burst[0].conditions.cold.candidate[49].elapsedMs = 550; // raw miss +250 > 200
  const burstV = judge(burst, workload);
  assert.equal(burstV.verdict, 'inconclusive');
  assert.equal(burstV.inconclusive, true);

  // 6. Capped-baseline regression catch: baseline warm p95 spiked +90 ms above p50, raw delta 50 <= 100, capped delta 120 > 100 -> inconclusive.
  const masked = oneHost();
  masked[0].load = idleLoad('5.00');
  masked[0].conditions.warm.baseline.forEach((x, i) => { x.elapsedMs = i >= 188 ? 190 : 100; });
  masked[0].conditions.warm.candidate.forEach((x, i) => { x.elapsedMs = i >= 188 ? 240 : 120; });
  const maskedV = judge(masked, workload);
  assert.equal(maskedV.verdict, 'inconclusive');
  assert.match(maskedV.inconclusiveReasons.join('\n'), /warm p95 capped delta 120\.0 > 100 ms/);

  // 7. Sustained high load above 0.34 / 3.3 (11.5 on 32-core, 3.5 on 8-core) -> inconclusive even with clean deltas.
  const high32 = oneHost().map((r) => ({ ...r, cpus: 32, load: idleLoad('11.50') }));
  assert.equal(judge(high32, workload).verdict, 'inconclusive');
  const high8 = oneHost().map((r) => ({ ...r, cpus: 8, load: idleLoad('3.50') }));
  assert.equal(judge(high8, workload).verdict, 'inconclusive');

  // 8. Genuine idle bound miss -> hard failed, never inconclusive.
  const idleMiss = oneHost();
  idleMiss[0].conditions.warm.candidate.forEach((x) => { x.elapsedMs = 250; });
  const idleMissV = judge(idleMiss, workload);
  assert.equal(idleMissV.verdict, 'failed');
  assert.equal(idleMissV.inconclusive, false);
  assert.deepEqual(idleMissV.inconclusiveReasons, []);

  // 9. Soundness failure under high load (load1 = 25.0, !s.ok or survivor) -> hard failed, never excused as inconclusive.
  const unsoundHigh = oneHost().map((r) => ({ ...r, cpus: 32, load: idleLoad('25.00') }));
  unsoundHigh[0].conditions.warm.candidate[0].ok = false;
  const unsoundV = judge(unsoundHigh, workload);
  assert.equal(unsoundV.verdict, 'failed');
  assert.equal(unsoundV.inconclusive, false);
  assert.match(unsoundV.failures.join('\n'), /failed calls/);

  // 10. Frozen workload copy missing qualification.contention throws QUALIFICATION_INPUT (plan round 2 F2).
  const noContention = structuredClone(workload);
  delete noContention.qualification.contention;
  assert.throws(() => judge(oneHost(), noContention), { code: 'QUALIFICATION_INPUT', message: /qualification\.contention/ });
});
