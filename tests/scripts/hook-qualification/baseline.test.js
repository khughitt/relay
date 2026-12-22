import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statistics } from '../../../scripts/hook-qualification/statistics.mjs';
import { validateManifest, checkAddition, checkNotices, checkDeployedBranch, checkRetainedWork, presentsInDispatch, runBaseline, workLists } from '../../../scripts/hook-qualification/baseline.mjs';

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

test('only an already-relayed Claude Code Stop may declare the addressed Stop guard as candidate-only work', () => {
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
  // The notice route's form is the same guard; any other flag is not.
  checkAddition(stopManifest(), { candidate: candidate([familiar, claim, refresh, addressed({ argv: ['relay', 'addressed', 'stop', '--include-notices'] })]), deployed: [deployed] });
  refused({ candidate: candidate([familiar, claim, refresh, addressed({ argv: ['relay', 'addressed', 'stop', '--include-notices', 'x'] })]) }, /exact addressed Stop guard/, 'an extra argument');
  // A guard for another event after the addressed guard is not a competing Stop guard.
  checkAddition(stopManifest(), { candidate: candidate([familiar, claim, refresh, addressed(), guard('tool', { kinds: ['pre-tool'] })]), deployed: [deployed] });
});

test('an already-relayed Claude Code or Codex PreToolUse may declare the exact mid-turn notice guard', () => {
  const CONTEXT = 'candidate:addressed-context';
  const toolManifest = (over = {}) => stopManifest({ event: 'PreToolUse', candidateOnly: CONTEXT, replacementMap: [{ invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' }], ...over });
  const guard = (over = {}) => ({ name: 'addressed-context', role: 'guard', kinds: ['before-tool'], nativeEvents: ['PreToolUse'], harnesses: ['claude-code'], argv: ['relay', 'addressed', 'context'], privateFields: [], timeoutMs: 750, purpose: 'addressed-delivery', ...over });
  const later = { name: 'ops-guard', role: 'guard', kinds: ['before-tool'], argv: ['relay-fixture-guard'], timeoutMs: 1000 };
  const configs = (over = {}, more = []) => ({ candidate: { schema: 3, searchPath: ['/f/bin'], subscribers: [guard(over), ...more] }, deployed: [{ schema: 2, subscribers: [] }] });
  for (const harness of ['claude-code', 'codex']) {
    const m = toolManifest({ harness });
    assert.equal(validateManifest(m, { harness, event: 'PreToolUse' }).candidateOnly, CONTEXT);
    assert.equal(presentsInDispatch(m), true);
    // Unlike the Stop guard, dispatch runs it itself, so a later guard does not change what it does.
    assert.equal(checkAddition(m, configs({ harnesses: [harness] }, [later])), 'addressed-context');
  }
  assert.equal(presentsInDispatch(stopManifest()), false);
  const plain = toolManifest(); delete plain.candidateOnly;
  assert.equal(presentsInDispatch(plain), false);
  assert.throws(() => validateManifest(toolManifest({ harness: 'agy' }), { harness: 'agy', event: 'PreToolUse' }), { code: 'BASELINE_INVALID' });
  assert.throws(() => validateManifest(toolManifest({ event: 'Stop' }), stopTarget), { message: /applies only to the Claude Code or Codex PreToolUse route/ });
  // Break caught: a guard given private fields, or the Stop command, would run as a process instead.
  for (const over of [{ privateFields: undefined }, { privateFields: ['toolInput'] }, { argv: ['relay', 'addressed', 'stop'] }, { harnesses: ['claude-code', 'codex'] }, { nativeEvents: undefined }, { purpose: undefined }]) {
    assert.throws(() => checkAddition(toolManifest(), configs(over)), { message: /not the exact addressed PreToolUse guard/ }, JSON.stringify(over));
  }
});

test('the deployed branch must run the bound relay on the bound config, in either written form', () => {
  const words = ['@NODE@', '@DEPLOYED@', 'hook', '--harness', 'claude-code', '--outer-ms', '600000', '--subscribers', '@CONFIG@/deployed.json', 'Stop'];
  const of = (argv, over = {}) => ({ harness: 'claude-code', event: 'Stop', baselineKind: 'deployed-relay-plus-native', deployed: { config: 'deployed.json', outerMs: 600000, ...over }, branches: [{ name: 'deployed-relay', role: 'deployed-relay', argv }] });
  const positional = (list) => ['/bin/sh', '-c', '"$@"', 'relay', ...list], quoted = (list) => ['/bin/sh', '-c', list.map((word) => (word.startsWith('@') ? `'${word}'` : word)).join(' ')];
  for (const form of [positional, quoted]) {
    checkDeployedBranch(of(form(words)));
    // Break caught: a branch naming another file times that file while the bound one's work is credited.
    for (const [index, other] of [[8, '@FIXTURE@/config/decoy.json'], [8, '@CONFIG@/other.json'], [1, '/elsewhere/relay.js'], [4, 'codex'], [6, '20000'], [9, 'PreToolUse']]) {
      assert.throws(() => checkDeployedBranch(of(form(words.with(index, other)))), { code: 'BASELINE_INVALID', message: /the deployed branch must run/ }, other);
    }
  }
  for (const argv of [words, ['/bin/sh', '-c', 'sleep 1; "$@"', 'relay', ...words], ['/bin/sh', '-c', `sleep 1; ${quoted(words)[2]}`], [...quoted(words), 'x']]) assert.throws(() => checkDeployedBranch(of(argv)), { message: /the deployed branch must run/ }, argv.join(' '));
  assert.throws(() => checkDeployedBranch(of(positional(words), { outerMs: undefined })), { message: /the deployed branch must run/ });
  checkDeployedBranch({ ...of([]), baselineKind: 'native-only', branches: [] });
});

test('a manifest may name the one literal matcher case it times', () => {
  assert.equal(validateManifest(stopManifest({ case: 'AskUserQuestion' }), stopTarget).case, 'AskUserQuestion');
  for (const bad of ['', 'a|b', '../x', 7, null]) assert.throws(() => validateManifest(stopManifest({ case: bad }), stopTarget), { code: 'BASELINE_INVALID', message: /matcher case/ }, String(bad));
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
  // until it writes, a second later: far more than a loaded host takes to start and drain a shell.
  const late = { name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', 'cat >/dev/null; setsid /bin/sh -c "sleep 1; printf out; printf err >&2" &'] };
  const m = manifest({ branches: [late, { name: 'turn-pause', role: 'native', argv: ['/bin/sh', '-c', 'cat >/dev/null'] }] });
  const r = await runBaseline(m, { event: 'PreToolUse', input: '{}', env: { PATH: '/usr/bin:/bin' }, cwd: '/', capture: true, drainMs: 10000 });
  assert.deepEqual(r.statuses, ['exited 0', 'exited 0']);
  assert.deepEqual(r.branches.map(({ stdout, stderr }) => [stdout, stderr]), [['out', 'err'], ['', '']]);
  assert.ok(r.branches[0].elapsedMs < 1000 && r.elapsedMs < 1000, `timed at the drain: branch ${r.branches[0].elapsedMs} ms, event ${r.elapsedMs} ms`);
});

test('a parallel baseline is timed on its critical path, never as a sum of branches', async () => {
  const m = manifest({ branches: [
    { name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', 'cat >/dev/null; sleep 1.2'] },
    { name: 'turn-pause', role: 'native', argv: ['/bin/sh', '-c', 'cat >/dev/null; sleep 1'] }] });
  const env = { PATH: '/usr/bin:/bin' };
  const parallel = await runBaseline(m, { event: 'PreToolUse', input: '{}', env, cwd: '/' });
  assert.ok(parallel.elapsedMs >= 1200 && parallel.elapsedMs < 2200, `critical path ${parallel.elapsedMs} ms (the branch sum is 2200 ms)`);
  assert.deepEqual(parallel.statuses, ['exited 0', 'exited 0']);
  const serial = await runBaseline({ ...m, schedule: { kind: 'serial', evidence: 'test' } }, { event: 'PreToolUse', input: '{}', env, cwd: '/' });
  assert.ok(serial.elapsedMs >= 2200, `serial ${serial.elapsedMs} ms`);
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

// agy routes through the whole runner (plan Task 9): a native-only baseline beside the prepared
// fixture, the payload from the agy route templates, and a pilot of the route. Each subprocess gets
// an environment built key by key, with HOME in the test's own directory and a fake GEMINI_API_KEY.
const runner = fileURLToPath(new URL('../../../scripts/hook-qualification/run.mjs', import.meta.url));
const relayRoot = fileURLToPath(new URL('../../..', import.meta.url));
const workloadFile = fileURLToPath(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url));
const agyTemplates = JSON.parse(readFileSync(new URL('../../../scripts/hook-qualification/agy-route-templates.json', import.meta.url), 'utf8'));
const contextChars = JSON.parse(readFileSync(workloadFile, 'utf8')).qualification.contextChars;
const onLinux = { skip: process.platform !== 'linux' };
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const agyEnv = (root) => ({ PATH: '/usr/bin:/bin', HOME: root, GEMINI_API_KEY: 'fake-gemini-key-for-tests', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const agySubscriber = (name, role, kind) => ({ name, role, ...(role === 'observer' ? { registry: 'snapshot' } : {}), harnesses: ['agy'], kinds: [kind], argv: [`relay-fixture-${role}`], timeoutMs: 1000 });
const stopSubscribers = [agySubscriber('familiar', 'observer', 'turn-end'), agySubscriber('claim-guard', 'guard', 'turn-end')];
const startSubscribers = [agySubscriber('familiar', 'observer', 'session-start'), agySubscriber('lore-profile-notice', 'notice', 'session-start'), agySubscriber('mindful-notice', 'notice', 'session-start')];

/** The prepared fixture and a one-route agy manifest set over it. */
function agyRoute(t, event, subscribers) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-agy-route-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prepared = spawnSync(process.execPath, [runner, '--prepare', '--output', root], { encoding: 'utf8', env: agyEnv(root) });
  assert.equal(prepared.status, 0, prepared.stderr);
  const config = join(root, 'fixture', 'config'), template = agyTemplates.manifests.find((m) => m.event === event);
  const write = (name, value) => { writeFileSync(join(config, name), `${JSON.stringify(value)}\n`, { mode: 0o600 }); return sha256(join(config, name)); };
  const configSha256 = write(`candidate-${event.toLowerCase()}.json`, { schema: 3, searchPath: ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'], subscribers });
  write('candidate-empty.json', { schema: 3, searchPath: [], subscribers: [] });
  writeFileSync(join(root, 'set.json'), `${JSON.stringify({ schema: 1, host: 'h', manifests: [{ schema: 1, host: 'h', harness: 'agy', version: '0.0.0', mode: 'interactive', event,
    baselineKind: 'native-only', settings: { repository: 'hq-local', commit: 'synthetic', path: 'synthetic', blob: 'synthetic' }, inventory: { relayedEvents: [] },
    schedule: { kind: 'parallel', evidence: 'synthetic' }, fixture: 'fixture', payload: template.payload, padField: template.padField,
    candidate: { config: `candidate-${event.toLowerCase()}.json`, configSha256 }, noSubscriber: { candidate: 'candidate-empty.json' },
    branches: subscribers.map((s) => ({ name: s.name, role: 'native', migrates: true, fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] })),
    replacementMap: subscribers.map((s) => ({ invocation: s.name, baseline: s.name, candidate: `candidate:${s.name}` })) }] })}\n`);
  /** One pilot of the route into its own output directory. */
  const pilot = (out, candidate = relayRoot) => {
    const r = spawnSync(process.execPath, [runner, '--candidate', candidate, '--baseline-manifest', join(root, 'set.json'), '--workload', workloadFile, '--output', join(root, out), '--pilot'],
      { encoding: 'utf8', env: agyEnv(root) });
    const work = join(root, out, `agy-${event}`, `${process.version}-pilot`), file = `${work}.json`;
    return { r, work, value: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
  };
  return { root, configSha256, pilot };
}
const configIn = (work, name) => JSON.parse(readFileSync(join(work, 'config', name), 'utf8'));

test('agy Stop: with the observer first and the guard second, both failure conditions replace the guard and relay fails open', onLinux, (t) => {
  const { pilot } = agyRoute(t, 'Stop', stopSubscribers);
  const { r, work, value } = pilot('out');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  const measured = configIn(work, 'measured-candidate-stop.json'), missing = configIn(work, 'missing.json'), hang = configIn(work, 'timeout.json');
  assert.deepEqual(missing.subscribers[0], measured.subscribers[0], 'the observer is kept in the missing condition');
  assert.deepEqual(missing.subscribers[1], { ...measured.subscribers[1], argv: ['relay-qualification-missing'] }, 'the guard\'s program is the one missing');
  assert.deepEqual(hang.subscribers[0], measured.subscribers[0], 'the observer is kept in the timeout condition');
  assert.deepEqual(hang.subscribers[1], { ...measured.subscribers[1], argv: ['relay-fixture-hang'], timeoutMs: 1000 }, 'the guard is the one that hangs');
  assert.deepEqual(value.conditions.missing.map((s) => [s.ok, s.expected, s.observed, s.fallback, s.stdout]), [[true, 'fail-open', 'fail-open', false, '']]);
  assert.deepEqual(value.conditions.timeout.map((s) => [s.ok, s.expected, s.observed, s.cleanup, s.stdout]), [[true, 'fail-open', 'fail-open', 'complete', '']]);
  assert.deepEqual(value.derivedConfigs, { missing: sha256(join(work, 'config', 'missing.json')), timeout: sha256(join(work, 'config', 'timeout.json')) });
});

test('agy SessionStart: a failing observer still lets both notices reach injectSteps, and the run is healthy', onLinux, (t) => {
  const { pilot } = agyRoute(t, 'SessionStart', startSubscribers);
  const { r, work, value } = pilot('out');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  assert.deepEqual(configIn(work, 'missing.json').subscribers.map((s) => s.argv[0]), ['relay-qualification-missing', 'relay-fixture-notice', 'relay-fixture-notice'], 'the observer is replaced');
  assert.deepEqual(configIn(work, 'timeout.json').subscribers.map((s) => s.argv[0]), ['relay-fixture-hang', 'relay-fixture-notice', 'relay-fixture-notice']);
  const both = `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: `${'n'.repeat(contextChars)}\n${'n'.repeat(contextChars)}` } }] })}\n`;
  assert.deepEqual(value.conditions.missing.map((s) => [s.ok, s.expected, s.observed, s.fallback, s.stdout]), [[true, 'allow', 'allow', false, both]]);
  // The empty-reply expectation is agy Stop's alone: the SessionStart timeout keeps no reply expectation.
  assert.deepEqual(value.conditions.timeout.map((s) => [s.ok, s.cleanup, 'expected' in s, s.stdout]), [[true, 'complete', false, both]]);
});

test('two agy work paths that differ only in the output directory give two measured digests and one template hash', onLinux, (t) => {
  const { pilot, configSha256 } = agyRoute(t, 'Stop', stopSubscribers);
  const runs = ['out-a', 'out-b'].map((out) => pilot(out));
  for (const { r } of runs) assert.equal(r.status, 0, r.stdout + r.stderr);
  const [a, b] = runs.map(({ value }) => value.candidate);
  assert.deepEqual([a.configSha256, b.configSha256], [configSha256, configSha256], 'one frozen template hash');
  assert.notEqual(a.measuredConfigSha256, b.measuredConfigSha256, 'each work path measured its own rendered config');
  for (const { work, value } of runs) assert.equal(value.candidate.measuredConfigSha256, sha256(join(work, 'config', 'measured-candidate-stop.json')));
});

// A candidate that is this relay, except that it continues the turn wherever relay fails open:
// the bridge's behaviour on a missing or timed-out guard.
test('agy Stop: a continue reply under the missing and timeout conditions fails the run', onLinux, (t) => {
  const { root, pilot } = agyRoute(t, 'Stop', stopSubscribers);
  const candidate = join(root, 'candidate');
  mkdirSync(join(candidate, 'bin'), { recursive: true });
  symlinkSync(join(relayRoot, 'src'), join(candidate, 'src'));
  writeFileSync(join(candidate, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(candidate, 'bin', 'relay.js'), `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const r = spawnSync(process.execPath, [${JSON.stringify(join(relayRoot, 'bin', 'relay.js'))}, ...process.argv.slice(2)], { input: readFileSync(0), encoding: 'utf8' });
process.stdout.write(r.stdout === '' && r.stderr !== '' ? '{"decision":"continue","reason":"agy-hook: the guard could not run"}\\n' : r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.status ?? 1;
`);
  const git = (...args) => spawnSync('git', ['-C', candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', env: agyEnv(root) });
  assert.equal(git('init', '--quiet').status, 0);
  assert.equal(git('rev-parse', '--show-toplevel').stdout.trim(), candidate);
  assert.equal(git('rev-parse', '--absolute-git-dir').stdout.trim(), join(candidate, '.git'));
  assert.equal(git('rev-parse', '--path-format=absolute', '--git-path', 'index').stdout.trim(), join(candidate, '.git', 'index'));
  git('add', '-A'); assert.equal(git('commit', '--quiet', '-m', 'candidate').status, 0);
  const { r, value } = pilot('out', candidate);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(value, r.stdout + r.stderr);
  const continued = '{"decision":"continue","reason":"agy-hook: the guard could not run"}\n';
  assert.deepEqual(value.conditions.missing.map((s) => [s.expected, s.observed, s.stdout]), [['fail-open', 'refusal', continued]]);
  assert.deepEqual(value.conditions.timeout.map((s) => [s.ok, s.expected, s.observed, s.cleanup]), [[false, 'fail-open', 'refusal', 'complete']]);
  assert.match(r.stdout, /missing first command: expected fail-open, observed refusal/);
  assert.match(r.stdout, /timeout with grandchild: expected fail-open, observed refusal/);
  // The healthy samples are this relay's own.
  for (const name of ['warm', 'cold', 'concurrent']) for (const s of value.conditions[name].candidate) assert.equal(s.ok, true, `${name} candidate`);
});

test('a native-only manifest where nothing migrates allows an empty replacement map with candidateObservers and candidateBranches', async () => {
  // Break caught (relay-41a213, review-spec-8 I1): Claude /clear had only retained lore on baseline and adds
  // tasks notices, familiar observer and five notices on candidate with nothing migrating.
  const { checkObservers } = await import('../../../scripts/hook-qualification/baseline.mjs');
  const clearNotices = ['candidate:tasks-halt-notice', 'candidate:lore-stale-notice', 'candidate:git-index-repair', 'candidate:lore-profile-notice', 'candidate:mindful-capture-notice'];
  const clearManifest = (over = {}) => manifest({
    event: 'SessionStart', case: 'clear', baselineKind: 'native-only', deployed: undefined,
    inventory: { relayedEvents: ['SessionStart'], relayedCases: { SessionStart: ['startup', 'resume'] } },
    branches: [{ name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }],
    candidateBranches: [{ name: 'tasks-notices', role: 'native', settingsEntry: 'tasks', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }],
    candidateObservers: ['candidate:familiar'],
    candidateNotices: clearNotices,
    replacementMap: [],
    ...over,
  });
  const target = { harness: 'claude-code', event: 'SessionStart' };
  const valid = validateManifest(clearManifest(), target);
  assert.deepEqual(valid.replacementMap, []);
  assert.deepEqual(valid.candidateObservers, ['candidate:familiar']);
  assert.equal(valid.candidateBranches.length, 1);

  const sub = (name, role = 'notice') => ({ name, role, ...(role === 'observer' ? { registry: 'snapshot' } : {}), kinds: ['session-start'], harnesses: ['claude-code'], argv: [`relay-fixture-${role}`], timeoutMs: 1000 });
  const candidate = { schema: 3, searchPath: ['/w/bin', '/f/bin'], subscribers: [sub('familiar', 'observer'), ...clearNotices.map((n) => sub(n.slice('candidate:'.length)))] };
  assert.deepEqual(checkObservers(valid, { candidate, deployed: [] }), ['familiar']);
  assert.deepEqual(checkNotices(valid, { candidate, deployed: [] }), clearNotices.map((n) => n.slice('candidate:'.length)));
  checkRetainedWork(valid, workLists({ deployed: null, candidate, native: [] }));

  // Refusals: empty replacementMap on deployed-relay-plus-native, with migrating native, or with no declared additions.
  assert.throws(() => validateManifest(manifest({ replacementMap: [] }), { harness: 'claude-code', event: 'PreToolUse' }), { code: 'BASELINE_INVALID', message: /replacement map/ });
  assert.throws(() => validateManifest(clearManifest({ branches: [{ name: 'lore', role: 'native', migrates: true, argv: ['/bin/x'] }] }), target), { code: 'BASELINE_INVALID', message: /replacement map/ });
  const bare = clearManifest(); delete bare.candidateObservers; delete bare.candidateNotices;
  assert.throws(() => validateManifest(bare, target), { code: 'BASELINE_INVALID', message: /replacement map/ });

  // Refusals on candidateObservers and candidateBranches.
  for (const bad of [[], 'candidate:familiar', ['familiar'], ['candidate:familiar', 'candidate:familiar']]) {
    assert.throws(() => validateManifest(clearManifest({ candidateObservers: bad }), target), { code: 'BASELINE_INVALID', message: /candidateObservers/ });
  }
  assert.throws(() => validateManifest(clearManifest({ candidateObservers: ['candidate:tasks-halt-notice'] }), target), { code: 'BASELINE_INVALID', message: /candidateNotices and candidateObservers/ });
  assert.throws(() => checkObservers(valid, { candidate: { ...candidate, subscribers: [sub('familiar', 'notice')] }, deployed: [] }), { code: 'BASELINE_INVALID', message: /must have role observer/ });
  assert.throws(() => checkObservers(valid, { candidate, deployed: [{ subscribers: [sub('familiar', 'observer')] }] }), { code: 'BASELINE_INVALID', message: /deployed side already runs familiar/ });
  for (const bad of [[], [{ name: 'x', role: 'deployed-relay', argv: ['/bin/x'], fixture: 'relay-fixture-native' }],
    [{ name: 'lore-checkout-rules', role: 'native', argv: ['/bin/x'], fixture: 'relay-fixture-native' }],
    [{ name: 'tasks-notices', role: 'native', migrates: true, argv: ['/bin/x'], fixture: 'relay-fixture-native' }],
    [{ name: 'tasks-notices', role: 'native', argv: ['/bin/x'] }]]) {
    assert.throws(() => validateManifest(clearManifest({ candidateBranches: bad }), target), { code: 'BASELINE_INVALID', message: /candidateBranches/ }, JSON.stringify(bad));
  }

  // M1: malformed inventory (null or primitive) fails with BASELINE_INVALID rather than TypeError,
  // and contradictory empty relayedCases for a relayed event is refused.
  const { eventRelayed } = await import('../../../scripts/hook-qualification/baseline.mjs');
  for (const badInventory of [null, 'SessionStart', 42, []]) {
    assert.throws(() => validateManifest(clearManifest({ inventory: badInventory }), target), { code: 'BASELINE_INVALID' }, JSON.stringify(badInventory));
  }
  assert.throws(() => eventRelayed({ relayedEvents: ['SessionStart'], relayedCases: { SessionStart: [] } }, 'SessionStart', 'clear'), { code: 'BASELINE_INVALID', message: /relayedCases\.SessionStart/ });
  assert.throws(() => validateManifest(clearManifest({ inventory: { relayedEvents: ['SessionStart'], relayedCases: { SessionStart: [] } } }), target), { code: 'BASELINE_INVALID', message: /relayedCases\.SessionStart/ });
});
