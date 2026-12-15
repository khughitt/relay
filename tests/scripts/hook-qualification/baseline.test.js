import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statistics } from '../../../scripts/hook-qualification/statistics.mjs';
import { validateManifest, checkAddition, checkNotices, checkRetainedWork, runBaseline, workLists } from '../../../scripts/hook-qualification/baseline.mjs';

const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('statistics use nearest rank with no outlier removal', () => {
  const samples = range(200, (i) => i + 1);
  assert.deepEqual(statistics(samples), { count: 200, p50: 100, p95: 190, p99: 198, max: 200 });
  assert.deepEqual(statistics([5]), { count: 1, p50: 5, p95: 5, p99: 5, max: 5 });
  for (const bad of [[], [1, NaN], 'x']) assert.throws(() => statistics(bad));
});

const manifest = (over = {}) => ({
  schema: 1, host: 'pilot-host', harness: 'claude-code', version: '2.1.322', mode: 'interactive', event: 'PreToolUse',
  baselineKind: 'deployed-relay-plus-native', settings: { repository: 'hq', commit: '99193f6c2232f98c044b5db1ebb548af33834733', path: 'harnesses/claude/settings.json', blob: '88971b5ae5ceb664d9eca1adbf986ebda6e7c950' },
  deployed: { version: '0.3.0', relayEntry: '/deployed/relay.js', packageSha256: 'a'.repeat(64), configSha256: 'b'.repeat(64) },
  schedule: { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' },
  branches: [{ name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', 'cat >/dev/null'] }, { name: 'turn-pause', role: 'native', argv: ['/bin/sh', '-c', 'cat >/dev/null'] }],
  replacementMap: [
    { invocation: 'ops-guard', baseline: 'deployed-relay:ops-guard', candidate: 'candidate:ops-guard' },
    { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
    { invocation: 'turn-pause', baseline: 'turn-pause', candidate: 'candidate:turn-pause' },
  ],
  candidate: { configSha256: 'c'.repeat(64) },
  ...over,
});

test('baseline selection is per harness and event and refuses a deployed baseline without its relay branch', () => {
  assert.equal(validateManifest(manifest(), { harness: 'claude-code', event: 'PreToolUse' }).baselineKind, 'deployed-relay-plus-native');
  assert.throws(() => validateManifest(manifest(), { harness: 'codex', event: 'PreToolUse' }), { code: 'BASELINE_INVALID' });
  assert.throws(() => validateManifest(manifest(), { harness: 'claude-code', event: 'PostToolUse' }), { code: 'BASELINE_INVALID' });
  assert.throws(() => validateManifest(manifest({ branches: [manifest().branches[1]] }), { harness: 'claude-code', event: 'PreToolUse' }), { code: 'BASELINE_INVALID', message: /deployed relay branch/ });
  assert.throws(() => validateManifest(manifest({ deployed: { ...manifest().deployed, packageSha256: undefined } }), { harness: 'claude-code', event: 'PreToolUse' }), { code: 'BASELINE_INVALID' });
  assert.throws(() => validateManifest(manifest({ schedule: { kind: 'parallel' } }), { harness: 'claude-code', event: 'PreToolUse' }), { code: 'BASELINE_INVALID', message: /evidence/ });
  const nativeOnly = manifest({ baselineKind: 'native-only', event: 'PostToolUse', deployed: null, branches: [manifest().branches[1]],
    replacementMap: [{ invocation: 'turn-pause', baseline: 'turn-pause', candidate: 'candidate:turn-pause' }] });
  assert.equal(validateManifest(nativeOnly, { harness: 'claude-code', event: 'PostToolUse' }).baselineKind, 'native-only');
  assert.throws(() => validateManifest({ ...nativeOnly, branches: manifest().branches }, { harness: 'claude-code', event: 'PostToolUse' }), { code: 'BASELINE_INVALID', message: /native-only/ });
});

test('retained subscriber work must be accounted exactly once on both sides', () => {
  const m = manifest();
  checkRetainedWork(m, { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'], candidate: ['candidate:ops-guard', 'candidate:turn-pause', 'candidate:familiar'] });
  assert.throws(() => checkRetainedWork(m, { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'], candidate: ['candidate:turn-pause'] }), { code: 'BASELINE_INVALID' }, 'existing work dropped from the candidate');
  assert.throws(() => checkRetainedWork(m, { baseline: ['turn-pause'], candidate: ['candidate:ops-guard', 'candidate:turn-pause', 'candidate:familiar'] }), { code: 'BASELINE_INVALID' }, 'existing work credited only to the candidate');
  assert.throws(() => checkRetainedWork({ ...m, replacementMap: [...m.replacementMap, m.replacementMap[0]] }, { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'], candidate: ['candidate:ops-guard', 'candidate:turn-pause', 'candidate:familiar'] }), { code: 'BASELINE_INVALID' });
});

// The deployed Donor-2 Stop route: three retained invocations, and the candidate's addressed guard
// declared as its one candidate-only addition.
const ADDITION = 'candidate:addressed-delivery';
const stopManifest = (over = {}) => manifest({ event: 'Stop', candidateOnly: ADDITION, replacementMap: [
  { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
  { invocation: 'claim-guard', baseline: 'claim-guard', candidate: 'candidate:tasks-claim-guard' },
  { invocation: 'harness-state-refresh', baseline: 'harness-state-refresh', candidate: 'candidate:harness-state-refresh' },
], ...over });
const stopTarget = { harness: 'claude-code', event: 'Stop' };
const stopBaseline = ['deployed-relay:familiar', 'claim-guard', 'harness-state-refresh'];
const stopCandidate = ['candidate:familiar', 'candidate:tasks-claim-guard', 'candidate:harness-state-refresh'];

test('only an already-relayed Claude Code Stop may declare the addressed guard as candidate-only work', () => {
  assert.equal(validateManifest(stopManifest(), stopTarget).candidateOnly, ADDITION);
  const refused = (over, pattern, target = stopTarget) => assert.throws(() => validateManifest(stopManifest(over), target), { code: 'BASELINE_INVALID', message: pattern }, JSON.stringify(over));
  refused({ candidateOnly: 'candidate:familiar' }, /candidateOnly/);
  refused({ candidateOnly: 'addressed-delivery' }, /candidateOnly/);
  refused({ candidateOnly: [ADDITION] }, /candidateOnly/);
  refused({ candidateOnly: null }, /candidateOnly/);
  refused({ event: 'PreToolUse' }, /Claude Code Stop/, { harness: 'claude-code', event: 'PreToolUse' });
  refused({ harness: 'codex' }, /Claude Code Stop/, { harness: 'codex', event: 'Stop' });
  refused({ baselineKind: 'native-only', deployed: undefined, branches: [manifest().branches[1]] }, /already-relayed/);
  refused({ replacementMap: [...stopManifest().replacementMap, { invocation: 'addressed', baseline: 'claim-guard', candidate: ADDITION }] }, /credits the candidate-only/);
  // Without a declaration the manifest is what it was.
  const plain = stopManifest(); delete plain.candidateOnly;
  assert.equal(Object.hasOwn(validateManifest(plain, stopTarget), 'candidateOnly'), false);
});

test('the declared addition is the one candidate invocation the replacement map does not pair', () => {
  const m = stopManifest();
  checkRetainedWork(m, { baseline: stopBaseline, candidate: [...stopCandidate, ADDITION] });
  checkRetainedWork(m, { baseline: [...stopBaseline].reverse(), candidate: [ADDITION, ...stopCandidate].reverse() });
  const refused = (sides, pattern, why) => assert.throws(() => checkRetainedWork(m, sides), { code: 'BASELINE_INVALID', message: pattern }, why);
  refused({ baseline: stopBaseline, candidate: stopCandidate }, /does not run its declared candidate-only/, 'a claimed addition absent from the candidate');
  refused({ baseline: stopBaseline, candidate: [...stopCandidate, ADDITION, ADDITION] }, /candidate work/, 'the addition run twice');
  refused({ baseline: stopBaseline, candidate: [...stopCandidate, ADDITION, 'candidate:other'] }, /unmapped candidate:other/, 'a second extra candidate');
  refused({ baseline: [...stopBaseline, 'turn-pause'], candidate: [...stopCandidate, ADDITION] }, /unmapped turn-pause/, 'an extra baseline invocation');
  refused({ baseline: stopBaseline, candidate: [...stopCandidate.slice(1), ADDITION] }, /missing candidate:familiar/, 'existing work omitted from the candidate');
  refused({ baseline: stopBaseline.slice(1), candidate: [...stopCandidate, ADDITION] }, /missing deployed-relay:familiar/, 'existing work omitted from the baseline');
  // Undeclared, the same extra guard is unmapped work, as before.
  const plain = stopManifest(); delete plain.candidateOnly;
  assert.throws(() => checkRetainedWork(plain, { baseline: stopBaseline, candidate: [...stopCandidate, ADDITION] }), { code: 'BASELINE_INVALID', message: /unmapped candidate:addressed-delivery/ });
  checkRetainedWork(plain, { baseline: stopBaseline, candidate: stopCandidate });
});

test('the declared addition is the exact last addressed Stop guard, and the deployed side has none', () => {
  const observer = (name) => ({ name, role: 'observer', registry: 'snapshot', kinds: ['turn-end'], harnesses: ['claude-code'], argv: ['relay-fixture-observer'], timeoutMs: 1000 });
  const guard = (name, over = {}) => ({ name, role: 'guard', kinds: ['turn-end'], harnesses: ['claude-code'], argv: ['relay-fixture-guard'], timeoutMs: 1000, ...over });
  const addressed = (over = {}) => guard('addressed-delivery', { nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750, purpose: 'addressed-delivery', ...over });
  const candidate = (subscribers = [observer('familiar'), guard('tasks-claim-guard'), observer('harness-state-refresh'), addressed()]) => ({ schema: 3, searchPath: ['/w/bin', '/f/bin'], subscribers });
  const deployed = { schema: 2, subscribers: [observer('familiar')] };
  assert.equal(checkAddition(stopManifest(), { candidate: candidate(), deployed: [deployed] }), 'addressed-delivery');
  const plain = stopManifest(); delete plain.candidateOnly;
  assert.equal(checkAddition(plain, { candidate: candidate(), deployed: [deployed] }), null, 'nothing is required of a manifest without an addition');
  const refused = (sides, pattern, why) => assert.throws(() => checkAddition(stopManifest(), { candidate: candidate(), deployed: [deployed], ...sides }), { code: 'BASELINE_INVALID', message: pattern }, why);
  const [familiar, claim, refresh] = candidate().subscribers;
  refused({ candidate: candidate([familiar, claim, refresh]) }, /no subscriber addressed-delivery/, 'the addition is absent');
  refused({ candidate: candidate([familiar, claim, refresh, addressed({ purpose: undefined })]) }, /exact addressed Stop guard/, 'no addressed purpose');
  refused({ candidate: candidate([familiar, claim, refresh, addressed({ argv: ['relay', 'addressed', 'stop', '--now'] })]) }, /exact addressed Stop guard/, 'other argv');
  refused({ candidate: candidate([familiar, claim, refresh, addressed({ argv: ['relay-fixture-guard'] })]) }, /exact addressed Stop guard/, 'a substitute command');
  refused({ candidate: candidate([familiar, claim, refresh, addressed({ role: 'observer' })]) }, /exact addressed Stop guard/, 'not a guard');
  refused({ candidate: candidate([familiar, claim, refresh, addressed({ nativeEvents: undefined })]) }, /exact addressed Stop guard/, 'not one native event');
  refused({ candidate: { ...candidate(), schema: 2 } }, /schema 3/, 'an older candidate schema');
  refused({ candidate: candidate([familiar, addressed(), claim, refresh]) }, /guard tasks-claim-guard after/, 'a matching guard after the addressed guard');
  refused({ candidate: candidate([familiar, claim, refresh, addressed(), { ...addressed(), name: 'second' }]) }, /guard second after|more than one/, 'a second addressed binding');
  refused({ deployed: [deployed, { schema: 2, subscribers: [observer('familiar'), addressed({ name: 'x' })] }] }, /deployed side already runs/, 'the deployed side has the guard');
  refused({ deployed: [{ schema: 2, subscribers: [guard('g', { argv: ['relay', 'addressed', 'stop'] })] }] }, /deployed side already runs/, 'the deployed side runs the command under another purpose');
  // A guard for another event after the addressed guard is not a competing Stop guard.
  checkAddition(stopManifest(), { candidate: candidate([familiar, claim, refresh, addressed(), guard('tool', { kinds: ['pre-tool'] })]), deployed: [deployed] });
});

test('retained work lists come from the configurations and native branches actually run', () => {
  const deployed = { schema: 1, subscribers: [{ name: 'ops-guard' }, { name: 'familiar' }] };
  const candidate = { schema: 3, searchPath: ['/usr/bin'], subscribers: [{ name: 'ops-guard' }, { name: 'turn-pause' }, { name: 'familiar' }] };
  const lists = workLists({ deployed, candidate, native: ['turn-pause'] });
  assert.deepEqual(lists, { baseline: ['deployed-relay:ops-guard', 'deployed-relay:familiar', 'turn-pause'], candidate: ['candidate:ops-guard', 'candidate:turn-pause', 'candidate:familiar'] });
  checkRetainedWork(manifest(), lists);
  const dropped = workLists({ deployed, candidate: { schema: 3, searchPath: ['/usr/bin'], subscribers: [{ name: 'turn-pause' }] }, native: ['turn-pause'] });
  assert.throws(() => checkRetainedWork(manifest(), dropped), { code: 'BASELINE_INVALID' });
});

test('only a named branch runs in its own environment', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-branch-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Each branch writes its own file: a branch counts as done at its exit, before its pipes close.
  const report = (name) => ({ name, role: name === 'deployed-relay' ? name : 'native', argv: ['/bin/sh', '-c', `cat >/dev/null; printf %s "$PATH" > ${join(dir, name)}`] });
  const m = manifest({ branches: [report('deployed-relay'), report('turn-pause')] });
  const r = await runBaseline(m, { event: 'PreToolUse', input: '{}', env: { PATH: '/usr/bin:/bin' }, branchEnv: { 'turn-pause': { PATH: '/bin:/usr/bin' } }, cwd: '/' });
  assert.deepEqual(r.statuses, ['exited 0', 'exited 0']);
  assert.deepEqual(['deployed-relay', 'turn-pause'].map((name) => readFileSync(join(dir, name), 'utf8')), ['/usr/bin:/bin', '/bin:/usr/bin']);
});

test('a captured branch keeps what it wrote after its group drained, without counting the wait', async () => {
  // The writer leaves the branch's group, so the group drains at once while the pipes stay open
  // until it writes, 150 ms later.
  const late = { name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', 'cat >/dev/null; setsid /bin/sh -c "sleep 0.15; printf out; printf err >&2" &'] };
  const m = manifest({ branches: [late, { name: 'turn-pause', role: 'native', argv: ['/bin/sh', '-c', 'cat >/dev/null'] }] });
  const r = await runBaseline(m, { event: 'PreToolUse', input: '{}', env: { PATH: '/usr/bin:/bin' }, cwd: '/', capture: true });
  assert.deepEqual(r.statuses, ['exited 0', 'exited 0']);
  assert.deepEqual(r.branches.map(({ stdout, stderr }) => [stdout, stderr]), [['out', 'err'], ['', '']]);
  assert.ok(r.branches[0].elapsedMs < 150 && r.elapsedMs < 150, `timed at the drain: branch ${r.branches[0].elapsedMs} ms, event ${r.elapsedMs} ms`);
});

test('a parallel baseline is timed on its critical path, never as a sum of branches', async () => {
  const m = manifest({ branches: [
    { name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', 'cat >/dev/null; sleep 0.3'] },
    { name: 'turn-pause', role: 'native', argv: ['/bin/sh', '-c', 'cat >/dev/null; sleep 0.2'] }] });
  const env = { PATH: '/usr/bin:/bin' };
  const parallel = await runBaseline(m, { event: 'PreToolUse', input: '{}', env, cwd: '/' });
  assert.ok(parallel.elapsedMs >= 300 && parallel.elapsedMs < 450, `critical path ${parallel.elapsedMs} ms (the branch sum is 500 ms)`);
  assert.deepEqual(parallel.statuses, ['exited 0', 'exited 0']);
  const serial = await runBaseline({ ...m, schedule: { kind: 'serial', evidence: 'test' } }, { event: 'PreToolUse', input: '{}', env, cwd: '/' });
  assert.ok(serial.elapsedMs >= 500, `serial ${serial.elapsedMs} ms`);
  await assert.rejects(runBaseline(m, { event: 'Stop', input: '{}', env, cwd: '/' }), { code: 'BASELINE_INVALID' });
});

// Codex SessionStart at the hq cutover: the deployed relay's observer and two migrating native
// notices are paired, and three notices with no deployed counterpart are declared as new work.
const NOTICES = ['candidate:tasks-halt-notice', 'candidate:lore-stale-notice', 'candidate:git-index-repair'];
const startTarget = { harness: 'codex', event: 'SessionStart' };
const startManifest = (over = {}) => manifest({ harness: 'codex', event: 'SessionStart', candidateNotices: NOTICES, replacementMap: [
  { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
  { invocation: 'claude-profile', baseline: 'claude-profile', candidate: 'candidate:lore-profile-notice' },
  { invocation: 'capture-notice', baseline: 'capture-notice', candidate: 'candidate:mindful-capture-notice' },
], ...over });
const startBaseline = ['deployed-relay:familiar', 'claude-profile', 'capture-notice'];
const startCandidate = ['candidate:familiar', 'candidate:lore-profile-notice', 'candidate:mindful-capture-notice'];

test('declared candidate notices name distinct candidate invocations the replacement map does not credit', () => {
  assert.deepEqual(validateManifest(startManifest(), startTarget).candidateNotices, NOTICES);
  const refused = (over, pattern) => assert.throws(() => validateManifest(startManifest(over), startTarget), { code: 'BASELINE_INVALID', message: pattern }, JSON.stringify(over));
  for (const bad of [[], 'candidate:tasks-halt-notice', ['tasks-halt-notice'], [NOTICES[0], NOTICES[0]], [null], ['candidate:']]) refused({ candidateNotices: bad }, /candidateNotices/);
  refused({ replacementMap: [...startManifest().replacementMap, { invocation: 'halt', baseline: 'claude-profile', candidate: NOTICES[0] }] }, /credits the candidate notice/);
  refused({ candidateOnly: NOTICES[0] }, /candidateOnly/);
  // A native-only baseline may declare them too: the notices run inside the candidate relay.
  const nativeOnly = startManifest({ baselineKind: 'native-only', deployed: undefined, branches: [manifest().branches[1]] });
  assert.deepEqual(validateManifest(nativeOnly, startTarget).candidateNotices, NOTICES);
  const plain = startManifest(); delete plain.candidateNotices;
  assert.equal(Object.hasOwn(validateManifest(plain, startTarget), 'candidateNotices'), false);
});

test('declared candidate notices are the candidate invocations the replacement map leaves unpaired', () => {
  const m = startManifest();
  checkRetainedWork(m, { baseline: startBaseline, candidate: [...startCandidate, ...NOTICES] });
  checkRetainedWork(m, { baseline: startBaseline, candidate: [NOTICES[2], ...startCandidate, NOTICES[0], NOTICES[1]] });
  const refused = (sides, pattern, why) => assert.throws(() => checkRetainedWork(m, sides), { code: 'BASELINE_INVALID', message: pattern }, why);
  refused({ baseline: startBaseline, candidate: [...startCandidate, NOTICES[0], NOTICES[1]] }, /does not run its declared candidate notice candidate:git-index-repair/, 'a declared notice absent');
  refused({ baseline: startBaseline, candidate: [...startCandidate, ...NOTICES, NOTICES[1]] }, /candidate work/, 'a notice run twice');
  refused({ baseline: startBaseline, candidate: [...startCandidate, ...NOTICES, 'candidate:other'] }, /unmapped candidate:other/, 'undeclared extra work');
  const plain = startManifest(); delete plain.candidateNotices;
  assert.throws(() => checkRetainedWork(plain, { baseline: startBaseline, candidate: [...startCandidate, ...NOTICES] }), { code: 'BASELINE_INVALID', message: /unmapped candidate:tasks-halt-notice/ });
});

test('each declared candidate notice is a candidate notice subscriber that no deployed configuration runs', () => {
  const sub = (name, role = 'notice') => ({ name, role, kinds: ['session-start'], harnesses: ['codex'], argv: [role === 'notice' ? 'relay-fixture-notice' : 'relay-fixture-observer'], timeoutMs: 1000 });
  const names = ['familiar', 'lore-profile-notice', 'mindful-capture-notice', 'tasks-halt-notice', 'lore-stale-notice', 'git-index-repair'];
  const candidate = (subscribers = names.map((n) => sub(n, n === 'familiar' ? 'observer' : 'notice'))) => ({ schema: 3, searchPath: ['/w/bin', '/f/bin'], subscribers });
  const deployed = { schema: 2, subscribers: [sub('familiar', 'observer')] };
  assert.deepEqual(checkNotices(startManifest(), { candidate: candidate(), deployed: [deployed] }), ['tasks-halt-notice', 'lore-stale-notice', 'git-index-repair']);
  const plain = startManifest(); delete plain.candidateNotices;
  assert.deepEqual(checkNotices(plain, { candidate: candidate(), deployed: [deployed] }), []);
  const refused = (sides, pattern, why) => assert.throws(() => checkNotices(startManifest(), { candidate: candidate(), deployed: [deployed], ...sides }), { code: 'BASELINE_INVALID', message: pattern }, why);
  refused({ candidate: candidate(candidate().subscribers.slice(0, 5)) }, /no subscriber git-index-repair/, 'a declared notice absent from the config');
  refused({ candidate: candidate(candidate().subscribers.map((s) => s.name === 'lore-stale-notice' ? { ...s, role: 'guard' } : s)) }, /lore-stale-notice has role guard; a candidate notice must have role notice/, 'a guard declared as a notice');
  refused({ deployed: [deployed, { schema: 2, subscribers: [sub('tasks-halt-notice')] }] }, /deployed side already runs tasks-halt-notice/, 'the deployed side has it');
});
