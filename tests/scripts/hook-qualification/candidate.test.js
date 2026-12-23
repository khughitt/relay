import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExecutable } from '../../../src/executable.js';
import { CANDIDATE_HOOK_PATH, renderTemplate, selectPrograms } from '../../../scripts/hook-qualification/candidate-config.mjs';
import { ADDRESSED_MARKER, ADDRESSED_WORK_SHA256, FIXTURE_WORK_SHA256 } from '../../../scripts/hook-qualification/fixture-programs.mjs';
import { judge } from '../../../scripts/hook-qualification/judge.mjs';

const workload = JSON.parse(readFileSync(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url), 'utf8'));

const runner = fileURLToPath(new URL('../../../scripts/hook-qualification/run.mjs', import.meta.url));
const subscriber = (name, command, over = {}) => ({ name, role: 'observer', registry: 'occurrence', kinds: ['session-start'], argv: [command], timeoutMs: 1000, ...over });
const template = (over = {}) => ({ schema: 3, searchPath: ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'], subscribers: [subscriber('o', 'relay-fixture-observer')], ...over });
const places = { work: '/w/route', fixture: '/f/fixture' };

test('both placeholders render in the search path and nothing else changes', () => {
  const text = `${JSON.stringify(template())}\n`;
  assert.equal(renderTemplate(text, places), `${JSON.stringify(template({ searchPath: ['/w/route/bin', '/f/fixture/bin', '/usr/bin', '/bin'] }), null, 2)}\n`);
  const plain = template({ searchPath: ['/usr/bin', '/bin'] });
  assert.deepEqual(JSON.parse(renderTemplate(JSON.stringify(plain), places)), plain);
});

test('a placeholder anywhere else is refused', () => {
  for (const bad of [template({ searchPath: ['@FIXTURE@/other'] }), template({ searchPath: ['@FIXTURE@'] }), template({ searchPath: ['@WORK@/bin/'] }),
    template({ subscribers: [subscriber('@WORK@', 'relay-fixture-observer')] }), template({ subscribers: [subscriber('o', 'relay-fixture-observer', { argv: ['relay-fixture-observer', '@FIXTURE@/bin'] })] }),
    template({ note: '@WORK@/bin' })]) {
    assert.throws(() => renderTemplate(JSON.stringify(bad), places), { message: /subscriber template: unexpected placeholder .*@(WORK|FIXTURE)@/ }, JSON.stringify(bad));
  }
});

// The prepared fixture, with the route's own bin beside it, as the runner lays them out.
function prepared(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-candidate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [runner, '--prepare', '--output', root], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root } });
  assert.equal(r.status, 0, r.stderr);
  const fixtureBin = join(root, 'fixture', 'bin'), workBin = join(root, 'work', 'bin');
  mkdirSync(workBin, { recursive: true });
  const programs = JSON.parse(readFileSync(join(root, 'fixture', 'programs.json'), 'utf8'));
  const searchPath = [workBin, fixtureBin, '/usr/bin', '/bin'];
  const select = (config, missing) => selectPrograms(config, { resolveExecutable, programs, fixtureBin, workBin, ...(missing ? { missing } : {}) });
  const config = (...subscribers) => ({ schema: 3, searchPath, subscribers });
  return { root, fixtureBin, workBin, programs, searchPath, select, config };
}

test('the prepared programs a candidate selects are credited by subscriber', async (t) => {
  const f = prepared(t), name = 'relay-fixture-observer';
  assert.deepEqual(await f.select(f.config(subscriber('o', name), subscriber('n', 'relay-fixture-notice'))), {
    o: { path: join(f.fixtureBin, name), sha256: f.programs[name].sha256, work: f.programs[name].work },
    n: { path: join(f.fixtureBin, 'relay-fixture-notice'), sha256: f.programs['relay-fixture-notice'].sha256, work: f.programs['relay-fixture-notice'].work } });
  // A listed link to the prepared program is that program.
  const links = join(f.root, 'links'); mkdirSync(links); symlinkSync(join(f.fixtureBin, name), join(links, name));
  assert.equal((await f.select({ ...f.config(subscriber('o', name)), searchPath: [links, ...f.searchPath] })).o.path, join(f.fixtureBin, name));
  // The route's own copy stands in for the timeout program alone.
  for (const program of ['relay-fixture-hang', name]) writeFileSync(join(f.workBin, program), readFileSync(join(f.fixtureBin, program)), { mode: 0o755 });
  assert.equal((await f.select(f.config(subscriber('h', 'relay-fixture-hang')))).h.path, join(f.workBin, 'relay-fixture-hang'));
  await assert.rejects(f.select(f.config(subscriber('o', name))), { message: `candidate subscriber o selects ${join(f.workBin, name)}, not the prepared program` });
});

test('another program of the same name, changed bytes or an unknown program is refused', async (t) => {
  const f = prepared(t), name = 'relay-fixture-observer', decoys = join(f.root, 'decoys');
  mkdirSync(decoys); writeFileSync(join(decoys, name), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  await assert.rejects(f.select({ ...f.config(subscriber('o', name)), searchPath: [decoys, ...f.searchPath] }), { message: `candidate subscriber o selects ${join(decoys, name)}, not the prepared program` });
  await assert.rejects(f.select(f.config(subscriber('o', 'sh'))), { message: /candidate subscriber o selects .*, not the prepared program/ });
  writeFileSync(join(f.fixtureBin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await assert.rejects(f.select(f.config(subscriber('o', name))), { message: /candidate subscriber o selects .*, not the prepared program/ });
});

test('a subscriber declared missing must not resolve, and any other must', async (t) => {
  const f = prepared(t);
  const config = f.config(subscriber('gone', 'relay-qualification-missing'), subscriber('o', 'relay-fixture-observer'));
  assert.deepEqual(Object.keys(await f.select(config, ['gone'])), ['o']);
  await assert.rejects(f.select(config), { code: 'EXECUTABLE_NOT_FOUND' });
  await assert.rejects(f.select(f.config(subscriber('gone', 'relay-fixture-observer')), ['gone']), { message: /candidate subscriber gone selects .*, but the missing-command condition needs none/ });
});

test("the candidate hook's own PATH holds no prepared program", (t) => {
  const f = prepared(t);
  for (const dir of CANDIDATE_HOOK_PATH.split(':')) for (const name of Object.keys(f.programs)) assert.equal(existsSync(join(dir, name)), false, join(dir, name));
});

// One whole native-only route: its frozen set beside the prepared fixture, and a pilot of it.
function route(f, { searchPath, candidate = fileURLToPath(new URL('../../..', import.meta.url)), speculative = false }) {
  const config = join(f.root, 'fixture', 'config'), out = join(f.root, 'out');
  const write = (file, value) => writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  write(join(config, 'candidate.json'), template({ searchPath, subscribers: [subscriber('notice', 'relay-fixture-notice', { role: 'notice', registry: undefined, harnesses: ['claude-code'] })] }));
  write(join(config, 'candidate-empty.json'), { schema: 3, searchPath: [], subscribers: [] });
  write(join(config, 'candidate-speculative.json'), template({ subscribers: [subscriber('prompt', 'relay-fixture-observer', { kinds: ['prompt'], harnesses: ['claude-code'] })] }));
  const configSha256 = createHash('sha256').update(readFileSync(join(config, 'candidate.json'))).digest('hex');
  write(join(f.root, 'set.json'), { schema: 1, host: 'h', manifests: [{ schema: 1, host: 'h', harness: 'claude-code', version: '0.0.0', mode: 'interactive', event: 'SessionStart', baselineKind: 'native-only',
    settings: { commit: 'synthetic', path: 'synthetic', blob: 'synthetic' }, inventory: { relayedEvents: [] }, schedule: { kind: 'parallel', evidence: 'synthetic' }, fixture: 'fixture',
    payload: { session_id: 's', hook_event_name: 'SessionStart', source: 'startup' }, candidate: { config: 'candidate.json', configSha256 },
    noSubscriber: { candidate: 'candidate-empty.json', ...(speculative ? { speculative: 'candidate-speculative.json' } : {}) },
    branches: [{ name: 'notice', role: 'native', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] },
      { name: 'kept', role: 'native', migrates: false, argv: ['/bin/sh', '-c', 'cat >/dev/null; command -v relay-fixture-native >/dev/null'] }],
    replacementMap: [{ invocation: 'notice', baseline: 'notice', candidate: 'candidate:notice' }] }] });
  const r = spawnSync(process.execPath, [runner, '--candidate', candidate, '--baseline-manifest', join(f.root, 'set.json'), '--workload', fileURLToPath(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url)), '--output', out, '--pilot'],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: f.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  return { r, result: join(out, 'claude-code-SessionStart', `${process.version}-pilot.json`), state: join(out, 'claude-code-SessionStart', `${process.version}-pilot`, 'state') };
}
const onLinux = { skip: process.platform !== 'linux' };

test('the runner refuses a candidate whose list selects another program, and measures nothing', onLinux, (t) => {
  const f = prepared(t), decoys = join(f.root, 'decoys');
  mkdirSync(decoys); writeFileSync(join(decoys, 'relay-fixture-notice'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  const { r, result, state } = route(f, { searchPath: [decoys, '@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'] });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, new RegExp(`candidate subscriber notice selects ${join(decoys, 'relay-fixture-notice')}, not the prepared program`));
  assert.match(r.stdout, /no result written/);
  assert.equal(existsSync(result), false);
  assert.equal(existsSync(state), false, 'no condition ran');
});

// A candidate that notes the PATH each of its hooks was launched with, and is otherwise this relay.
test('every candidate hook runs without a fixture program on its PATH, and a kept native branch with one', onLinux, (t) => {
  const f = prepared(t), candidate = join(f.root, 'candidate'), log = join(f.root, 'hook-paths');
  const relay = (path) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
  mkdirSync(join(candidate, 'bin'), { recursive: true });
  symlinkSync(relay('src'), join(candidate, 'src'));
  writeFileSync(join(candidate, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(candidate, 'bin', 'relay.js'), `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, \`\${process.env.PATH}\\n\`);
process.argv[1] = ${JSON.stringify(relay('bin/relay.js'))};
await import(${JSON.stringify(new URL('../../../bin/relay.js', import.meta.url).href)});
`);
  const git = (...args) => spawnSync('git', ['-C', candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: f.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  assert.equal(git('init', '--quiet').status, 0);
  assert.equal(git('rev-parse', '--show-toplevel').stdout.trim(), candidate);
  assert.equal(git('rev-parse', '--absolute-git-dir').stdout.trim(), join(candidate, '.git'));
  git('add', '-A'); assert.equal(git('commit', '--quiet', '-m', 'candidate').status, 0);
  const { r, result } = route(f, { searchPath: ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'], candidate, speculative: true });
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  const { conditions, candidate: recorded } = JSON.parse(readFileSync(result, 'utf8'));
  assert.equal(recorded.selected.notice.path, join(f.fixtureBin, 'relay-fixture-notice'));
  // The kept branch exits 0 only with a fixture program on its PATH; it runs on both sides.
  for (const name of ['warm', 'cold', 'concurrent']) for (const side of ['baseline', 'candidate']) for (const sample of conditions[name][side]) {
    assert.deepEqual([sample.ok, sample.statuses], [true, ['exited 0', 'exited 0']], `${name} ${side}`);
  }
  // Warm, cold, missing, timeout, the concurrent batch, empty, speculative and the two start probes.
  const paths = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(paths.length, 4 + conditions.concurrent.candidate.length + 4);
  assert.deepEqual([...new Set(paths)], [CANDIDATE_HOOK_PATH]);
});

test('the addressed stand-in is selected as relay from the fixture, and a substitute relay is refused', async (t) => {
  const f = prepared(t);
  const addressed = { name: 'addressed-delivery', role: 'guard', kinds: ['turn-end'], harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750, purpose: 'addressed-delivery' };
  assert.deepEqual(await f.select(f.config(addressed)), { 'addressed-delivery': { path: join(f.fixtureBin, 'relay'), sha256: f.programs.relay.sha256, work: ADDRESSED_WORK_SHA256 } });
  const decoys = join(f.root, 'decoys');
  mkdirSync(decoys); writeFileSync(join(decoys, 'relay'), readFileSync(join(f.fixtureBin, 'relay')), { mode: 0o755 });
  await assert.rejects(f.select({ ...f.config(addressed), searchPath: [decoys, ...f.searchPath] }), { message: `candidate subscriber addressed-delivery selects ${join(decoys, 'relay')}, not the prepared program` });
  writeFileSync(join(f.workBin, 'relay'), readFileSync(join(f.fixtureBin, 'relay')), { mode: 0o755 });
  await assert.rejects(f.select(f.config(addressed)), { message: /selects .*work\/bin\/relay, not the prepared program/ });
});

test('the addressed stand-in runs only as relay addressed stop, with or without notices, and marks its one note', onLinux, (t) => {
  const f = prepared(t), notes = join(f.root, 'notes');
  const run = (...args) => spawnSync(join(f.fixtureBin, 'relay'), args, { input: '{}', encoding: 'utf8', env: { PATH: '/usr/bin:/bin', RELAY_PILOT_PPID_FILE: notes } });
  for (const bad of [[], ['addressed'], ['addressed', 'stop', 'x'], ['stop', 'addressed'], ['addressed', 'stop', ''], ['addressed', 'stop', '--include-notices', 'x'], ['addressed:stop']]) assert.equal(run(...bad).status, 64, bad.join(' '));
  assert.equal(existsSync(notes), false, 'a refused invocation notes nothing');
  for (const args of [['addressed', 'stop'], ['addressed', 'stop', '--include-notices']]) {
    const r = run(...args);
    assert.deepEqual([r.status, r.stdout], [0, '{"decision":"allow"}'], r.stderr);
  }
  const lines = readFileSync(notes, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, new RegExp(`^${ADDRESSED_MARKER} \\d+ `));
});

// A relayed Claude Code Stop route against a test-owned stand-in for the deployed relay. One that reads
// schema 2 runs its subscribers by name from PATH, and one that reads schema 3 through the config's search
// path alone, as the deployed relays do; its package exports the loader and resolver a schema-3 relay has.
const deployedRelay = (schema) => `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const input = readFileSync(0);
const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--subscribers') + 1], 'utf8'));
if (config.schema !== ${schema}) { process.stderr.write('deployed stand-in reads schema ${schema}\\n'); process.exit(2); }
const env = ${schema === 3 ? "{ ...process.env, PATH: config.searchPath.join(':') }" : 'process.env'};
for (const s of config.subscribers) if (spawnSync(s.argv[0], s.argv.slice(1), { input, env, stdio: ['pipe', 'ignore', 'inherit'] }).status !== 0) process.exit(1);
`;
const deployedSources = (schema) => schema === 3
  ? { 'src/index.js': `import { dirname } from 'node:path';
import { loadSubscribers as load } from ${JSON.stringify(new URL('../../../src/index.js', import.meta.url).href)};
// The loader relay 0.13.0 exports, which checks the directory its caller names.
export const loadSubscribers = async ({ configDir, subscribersPath }) => {
  if (configDir !== dirname(subscribersPath)) throw new Error(\`\${subscribersPath} must be in a 0700 directory\`);
  return load({ subscribersPath });
};\n`,
    'src/executable.js': `export { resolveExecutable } from ${JSON.stringify(new URL('../../../src/executable.js', import.meta.url).href)};\n` }
  : { 'src/index.js': 'export {};\n' };
const stopSubscriber = (name, command, over = {}) => ({ name, role: 'observer', registry: 'snapshot', harnesses: ['claude-code'], kinds: ['turn-end'], argv: [command], timeoutMs: 1000, ...over });
const addressedGuard = { name: 'addressed-delivery', role: 'guard', harnesses: ['claude-code'], kinds: ['turn-end'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750, purpose: 'addressed-delivery' };
const donorStandIns = [stopSubscriber('familiar', 'relay-fixture-observer'), stopSubscriber('tasks-claim-guard', 'relay-fixture-guard', { role: 'guard', registry: undefined }),
  stopSubscriber('harness-state-refresh', 'relay-fixture-observer', { registry: 'occurrence' })];
function stopRoute(f, { subscribers = [...donorStandIns, addressedGuard], declare = true, deployedSchema = 2, deployedSearchPath = template().searchPath, strayLink = false, branchConfig = '@CONFIG@/deployed-stop.json', harness = 'claude-code', event = 'Stop', kind = 'turn-end', natives = ['claim-guard', 'harness-state-refresh'], extra = {} } = {}) {
  const config = join(f.root, 'fixture', 'config'), out = join(f.root, 'out'), deployed = join(f.root, 'deployed');
  const write = (file, value) => { writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 }); return createHash('sha256').update(readFileSync(file)).digest('hex'); };
  for (const dir of ['bin', 'src']) mkdirSync(join(deployed, dir), { recursive: true });
  writeFileSync(join(deployed, 'package.json'), '{"type":"module","version":"0.0.0-stand-in"}\n');
  writeFileSync(join(deployed, 'bin', 'relay.js'), deployedRelay(deployedSchema));
  const sources = deployedSources(deployedSchema);
  for (const [file, text] of Object.entries(sources)) writeFileSync(join(deployed, file), text);
  if (strayLink) symlinkSync('index.js', join(deployed, 'src', 'linked.js'));
  const fileList = ['package.json', 'bin/relay.js', ...Object.keys(sources)].map((p) => `${createHash('sha256').update(readFileSync(join(deployed, p))).digest('hex')}  ${p}\n`).join('');
  writeFileSync(join(f.root, 'deployed-files.sha256'), fileList);
  const deployedConfig = { schema: deployedSchema, ...(deployedSchema === 3 ? { searchPath: deployedSearchPath } : {}), subscribers: [stopSubscriber('familiar', 'relay-fixture-observer', { harnesses: [harness], kinds: [kind], ...(deployedSchema === 3 ? { privateFields: [] } : {}) })] };
  const configSha256 = write(join(config, 'deployed-stop.json'), deployedConfig);
  write(join(config, 'deployed-empty.json'), { schema: deployedSchema, ...(deployedSchema === 3 ? { searchPath: [] } : {}), subscribers: [] });
  write(join(config, 'candidate-empty.json'), { schema: 3, searchPath: [], subscribers: [] });
  const candidateSha256 = write(join(config, 'candidate-stop.json'), template({ subscribers }));
  const native = (name, migrates = true) => ({ name, role: 'native', migrates, fixture: 'relay-fixture-native',
    argv: ['/bin/sh', '-c', `${migrates ? '' : 'RELAY_PILOT_PPID_FILE=/dev/null '}'@FIXTURE@/bin/relay-fixture-native'`] });
  write(join(f.root, 'set.json'), { schema: 1, host: 'h', manifests: [{ schema: 1, host: 'h', harness, version: '0.0.0', mode: 'interactive', event,
    baselineKind: 'deployed-relay-plus-native', settings: { commit: 'synthetic', path: 'synthetic', blob: 'synthetic' }, inventory: { relayedEvents: [event] },
    schedule: { kind: 'parallel', evidence: 'synthetic' }, fixture: 'fixture',
    deployed: { version: '0.0.0-stand-in', relayEntry: join(deployed, 'bin', 'relay.js'), packageSha256: createHash('sha256').update(fileList).digest('hex'), configSha256,
      config: 'deployed-stop.json', fileList: 'deployed-files.sha256', outerMs: 600000 },
    candidate: { config: 'candidate-stop.json', configSha256: candidateSha256 }, ...(declare ? { candidateOnly: 'candidate:addressed-delivery' } : {}),
    branches: [...natives.map((name) => native(name)), { name: 'deployed-relay', role: 'deployed-relay',
      argv: ['/bin/sh', '-c', `'@NODE@' '@DEPLOYED@' hook --harness ${harness} --outer-ms 600000 --subscribers '${branchConfig}' ${event}`] }, native('turn-pause', false)],
    replacementMap: [{ invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
      { invocation: 'claim-guard', baseline: 'claim-guard', candidate: 'candidate:tasks-claim-guard' },
      { invocation: 'harness-state-refresh', baseline: 'harness-state-refresh', candidate: 'candidate:harness-state-refresh' }],
    payload: event === 'Stop' ? { session_id: 'qualification-Stop', hook_event_name: 'Stop', stop_hook_active: false } : { session_id: `qualification-${event}`, hook_event_name: event, source: 'startup' },
    noSubscriber: { deployed: 'deployed-empty.json', candidate: 'candidate-empty.json' }, ...extra }] });
  const r = spawnSync(process.execPath, [runner, '--candidate', fileURLToPath(new URL('../../..', import.meta.url)), '--baseline-manifest', join(f.root, 'set.json'),
    '--workload', fileURLToPath(new URL('../../../scripts/hook-qualification/workload.json', import.meta.url)), '--output', out, '--pilot'],
  { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: f.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const dir = join(out, `${harness}-${event}${extra.case ? `_${extra.case}` : ''}`);
  return { r, result: join(dir, `${process.version}-pilot.json`), state: join(dir, `${process.version}-pilot`, 'state') };
}

test('a declared addressed guard runs once in every timed candidate sample and never in the baseline', onLinux, (t) => {
  const f = prepared(t);
  const { r, result } = stopRoute(f);
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  const value = JSON.parse(readFileSync(result, 'utf8'));
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  for (const name of ['warm', 'cold', 'concurrent']) {
    for (const s of value.conditions[name].candidate) assert.deepEqual([s.ok, s.invocations, s.addressedInvocations], [true, 4, 1], `${name} candidate`);
    for (const s of value.conditions[name].baseline) assert.deepEqual([s.ok, s.invocations, s.addressedInvocations], [true, 3, 0], `${name} baseline`);
  }
  assert.deepEqual(value.addition, { invocation: 'candidate:addressed-delivery', subscriber: 'addressed-delivery', program: join(f.fixtureBin, 'relay'), sha256: f.programs.relay.sha256, work: ADDRESSED_WORK_SHA256 });
  assert.equal(value.fixtures.candidate['candidate:addressed-delivery'], ADDRESSED_WORK_SHA256);
  assert.equal(value.manifest.candidateOnly, 'candidate:addressed-delivery');
  assert.equal(value.deployedDigest, value.manifest.deployed.packageSha256, 'the deployed package matches its frozen file list');
  // The failure probes keep replacing a retained subscriber.
  assert.deepEqual(value.conditions.missing.map((s) => [s.ok, s.observed, s.fallback]), [[true, 'allow', false]]);
  assert.deepEqual(value.conditions.timeout.map((s) => s.cleanup), ['complete']);
  // One host's pilot never qualifies; its judge names the missing results, not the addition.
  const verdict = judge([value], workload);
  assert.equal(verdict.passed, false);
  assert.match(verdict.failures.join('\n'), /needs a Node 22 and a development runtime run/);
  assert.doesNotMatch(verdict.failures.join('\n'), /addition|addressed|fixture work/);
});

// The Codex SessionStart cutover shape: the deployed observer and two migrating natives paired, and a
// new notice with no deployed counterpart declared as a candidate notice.
const startSubscriber = (name, role = 'notice') => ({ name, role, ...(role === 'observer' ? { registry: 'snapshot' } : {}), harnesses: ['codex'], kinds: ['session-start'],
  argv: [role === 'observer' ? 'relay-fixture-observer' : 'relay-fixture-notice'], timeoutMs: 1000 });
const startStandIns = [startSubscriber('familiar', 'observer'), startSubscriber('lore-profile-notice'), startSubscriber('mindful-capture-notice')];
const startRoute = (f, { subscribers = [...startStandIns, startSubscriber('tasks-halt-notice')], notices = ['candidate:tasks-halt-notice'] } = {}) => stopRoute(f, {
  harness: 'codex', event: 'SessionStart', kind: 'session-start', declare: false, subscribers,
  extra: { ...(notices ? { candidateNotices: notices } : {}), replacementMap: [{ invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
    { invocation: 'claude-profile', baseline: 'claim-guard', candidate: 'candidate:lore-profile-notice' },
    { invocation: 'capture-notice', baseline: 'harness-state-refresh', candidate: 'candidate:mindful-capture-notice' }] } });

test('a declared candidate notice runs in every timed candidate sample and its program is recorded', onLinux, (t) => {
  const f = prepared(t);
  const { r, result } = startRoute(f);
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  const value = JSON.parse(readFileSync(result, 'utf8'));
  for (const name of ['warm', 'cold', 'concurrent']) {
    for (const s of value.conditions[name].candidate) assert.deepEqual([s.ok, s.invocations], [true, 4], `${name} candidate`);
    for (const s of value.conditions[name].baseline) assert.deepEqual([s.ok, s.invocations], [true, 3], `${name} baseline`);
  }
  const notice = f.programs['relay-fixture-notice'];
  assert.deepEqual(value.notices, [{ invocation: 'candidate:tasks-halt-notice', subscriber: 'tasks-halt-notice', program: join(f.fixtureBin, 'relay-fixture-notice'), sha256: notice.sha256, work: FIXTURE_WORK_SHA256 }]);
  assert.equal(value.fixtures.candidate['candidate:tasks-halt-notice'], FIXTURE_WORK_SHA256);
  const verdict = judge([value], workload);
  assert.match(verdict.failures.join('\n'), /needs a Node 22 and a development runtime run/);
  assert.doesNotMatch(verdict.failures.join('\n'), /notice|fixture work/);
});

test('the runner refuses a candidate notice it cannot account for before any condition runs', onLinux, async (t) => {
  const cases = [
    [{ notices: null }, /unmapped candidate:tasks-halt-notice/],
    [{ subscribers: startStandIns }, /does not run its declared candidate notice candidate:tasks-halt-notice|no subscriber tasks-halt-notice/],
    [{ subscribers: [...startStandIns, { ...startSubscriber('tasks-halt-notice', 'observer') }] }, /tasks-halt-notice has role observer; a candidate notice must have role notice/],
    [{ subscribers: [startSubscriber('tasks-halt-notice'), ...startStandIns] }, /failure probes would replace the candidate notice tasks-halt-notice/],
  ];
  for (const [options, pattern] of cases) {
    await t.test(String(pattern), (tt) => {
      const f = prepared(tt);
      const { r, result, state } = startRoute(f, options);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, pattern);
      assert.equal(existsSync(result), false);
      assert.equal(existsSync(state), false, 'no condition ran');
    });
  }
});

test('a symlink in the deployed package is a recorded mismatch, never silently skipped', onLinux, (t) => {
  // Break caught: a walk that skips links accepts a deployed package holding code the frozen list never covered.
  const { r, result } = stopRoute(prepared(t), { strayLink: true });
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(result, 'utf8')).deployedDigest,
    'mismatch: the deployed package cannot be read: unsupported deployed package entry src/linked.js');
});

test('the runner refuses an addition it cannot account for before any condition runs', onLinux, async (t) => {
  const cases = [
    [{ declare: false }, /unmapped candidate:addressed-delivery/],
    [{ subscribers: donorStandIns }, /the candidate config has no subscriber addressed-delivery/],
    [{ subscribers: [{ ...addressedGuard, timeoutMs: 750 }, donorStandIns[0], { ...donorStandIns[1], role: 'observer', registry: 'snapshot' }, donorStandIns[2]] }, /failure probes would replace the addressed guard/],
    [{ deployedSchema: 3, deployedSearchPath: ['/usr/bin'] }, /relay-fixture-observer/],
  ];
  for (const [options, pattern] of cases) {
    await t.test(String(pattern), (tt) => {
      const f = prepared(tt);
      const { r, result, state } = stopRoute(f, options);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, pattern);
      assert.equal(existsSync(result), false);
      assert.equal(existsSync(state), false, 'no condition ran');
    });
  }
});

test('a deployed relay that reads schema 3 runs, and is credited with, the program its own search path selects', onLinux, (t) => {
  const f = prepared(t);
  const { r, result } = stopRoute(f, { deployedSchema: 3 });
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  const value = JSON.parse(readFileSync(result, 'utf8'));
  for (const name of ['warm', 'cold', 'concurrent']) for (const s of value.conditions[name].baseline) assert.deepEqual([s.ok, s.invocations], [true, 3], name);
  const observer = f.programs['relay-fixture-observer'];
  assert.deepEqual(value.deployedConfig.selected, { familiar: { path: join(f.fixtureBin, 'relay-fixture-observer'), sha256: observer.sha256, work: FIXTURE_WORK_SHA256 } });
  assert.equal(value.fixtures.baseline['deployed-relay:familiar'], FIXTURE_WORK_SHA256);
  // Break caught: a decoy earlier on the deployed search path would run while the fixture's work is credited.
  const g = prepared(t), decoys = join(g.root, 'decoys');
  mkdirSync(decoys); writeFileSync(join(decoys, 'relay-fixture-observer'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  const refused = stopRoute(g, { deployedSchema: 3, deployedSearchPath: [decoys, ...template().searchPath] });
  assert.equal(refused.r.status, 1);
  assert.match(refused.r.stderr, new RegExp(`deployed subscriber familiar selects ${join(decoys, 'relay-fixture-observer')}, not the prepared program`));
  assert.equal(existsSync(refused.state), false, 'no condition ran');
});

test('the runner refuses a deployed branch that names another config than the bound one, and measures nothing', onLinux, (t) => {
  const f = prepared(t), decoy = join(f.root, 'fixture', 'config', 'decoy.json');
  const { r, state } = stopRoute(f, { deployedSchema: 3, branchConfig: '@FIXTURE@/config/decoy.json' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /claude-code Stop: the deployed branch must run .*@CONFIG@\/deployed-stop\.json/);
  assert.equal(existsSync(state), false, decoy);
});

// A PreToolUse route whose candidate adds the mid-turn notice presenter to the deployed observer.
const contextGuard = (harness) => ({ name: 'addressed-context', role: 'guard', harnesses: [harness], kinds: ['before-tool'], nativeEvents: ['PreToolUse'],
  argv: ['relay', 'addressed', 'context'], privateFields: [], timeoutMs: 750, purpose: 'addressed-delivery' });
const toolRoute = (f, { harness = 'claude-code', guard = contextGuard(harness), extra = {}, ...options } = {}) => stopRoute(f, { harness, event: 'PreToolUse', kind: 'before-tool', natives: [], declare: false,
  subscribers: [stopSubscriber('familiar', 'relay-fixture-observer', { harnesses: [harness], kinds: ['before-tool'] }), guard], ...options,
  extra: { candidateOnly: 'candidate:addressed-context', payload: { session_id: 'qualification-PreToolUse', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } },
    replacementMap: [{ invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' }], ...extra } });

for (const [harness, deployedSchema] of [['claude-code', 2], ['codex', 3]]) test(`${harness}: every timed PreToolUse call presents its own notice, and a batch shares one`, onLinux, (t) => {
  const f = prepared(t);
  const { r, result, state } = toolRoute(f, { harness, deployedSchema });
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  const value = JSON.parse(readFileSync(result, 'utf8'));
  for (const name of ['warm', 'cold']) {
    for (const s of value.conditions[name].candidate) assert.deepEqual([s.ok, s.invocations, s.presented, s.stderr], [true, 1, 1, ''], `${name} candidate`);
    for (const s of value.conditions[name].baseline) assert.deepEqual([s.ok, s.invocations, s.presented], [true, 1, undefined], `${name} baseline`);
  }
  const batch = value.conditions.concurrent.candidate;
  assert.deepEqual([batch.length, batch.filter((s) => s.presented === 1).length, batch.every((s) => s.ok)], [4, 1, true]);
  assert.deepEqual(value.addition, { invocation: 'candidate:addressed-context', subscriber: 'addressed-context', inDispatch: true });
  assert.equal(Object.hasOwn(value.fixtures.candidate, 'candidate:addressed-context'), false, 'no fixture work is credited to it');
  assert.equal(existsSync(join(state, 'warm-candidate')), true, 'the state behind the short path is in the output directory');
  const failures = judge([value], workload).failures.join('\n');
  assert.match(failures, /needs a Node 22 and a development runtime run/);
  assert.doesNotMatch(failures, /addressed|presented|failure diagnostic|fixture work/);
});

test('a set may time one matcher case of a route beside its other cases', onLinux, async (t) => {
  const ask = { session_id: 'qualification-PreToolUse', hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [] } };
  const { r, result } = toolRoute(prepared(t), { extra: { case: 'AskUserQuestion', payload: ask } });
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(result, 'utf8')).route.case, 'AskUserQuestion');
  // Break caught: a case label over another tool's payload would qualify a case nobody timed.
  const wrong = toolRoute(prepared(t), { extra: { case: 'AskUserQuestion' } });
  assert.match(wrong.r.stderr, /claude-code:PreToolUse@AskUserQuestion: the payload is not of the manifest's matcher case/);
  assert.equal(existsSync(wrong.result), false);
});

test('Claude SessionStart clear pilots against native-only baseline with unchanged native work on both sides and new native, observer and notices charged to candidate', onLinux, (t) => {
  // Break caught (relay-41a213, review-spec-8 I1): /clear keeps lore on both sides and adds native tasks notices,
  // familiar observer (first subscriber, targeted by failure probes when replacementMap is empty) and five notices.
  const f = prepared(t), config = join(f.root, 'fixture', 'config'), out = join(f.root, 'out');
  const write = (file, value) => { writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 }); return createHash('sha256').update(readFileSync(file)).digest('hex'); };
  const noticeNames = ['tasks-halt-notice', 'lore-stale-notice', 'git-index-repair', 'lore-profile-notice', 'mindful-capture-notice'];
  const subscribers = [
    subscriber('familiar', 'relay-fixture-observer', { role: 'observer', registry: 'snapshot', harnesses: ['claude-code'] }),
    ...noticeNames.map((name) => subscriber(name, 'relay-fixture-notice', { role: 'notice', registry: undefined, harnesses: ['claude-code'] })),
  ];
  const candidateSha256 = write(join(config, 'candidate-clear.json'), template({ subscribers }));
  write(join(config, 'candidate-empty.json'), { schema: 3, searchPath: [], subscribers: [] });
  const setFile = join(f.root, 'clear-set.json');
  const writeSet = (over = {}) => write(setFile, { schema: 1, host: 'h', manifests: [{
    schema: 1, host: 'h', harness: 'claude-code', version: '2.1.355', mode: 'interactive', event: 'SessionStart', case: 'clear',
    baselineKind: 'native-only',
    settings: { repository: 'hq', commit: '9'.repeat(40), path: 'harnesses/claude/settings.json', blob: '8'.repeat(40) },
    inventory: { relayedEvents: ['SessionStart'], relayedCases: { SessionStart: ['startup', 'resume'] } },
    schedule: { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' },
    fixture: 'fixture',
    payload: { session_id: 'qualification-clear', transcript_path: '/t/clear.jsonl', hook_event_name: 'SessionStart', source: 'clear' },
    candidate: { config: 'candidate-clear.json', configSha256: candidateSha256 },
    noSubscriber: { candidate: 'candidate-empty.json' },
    branches: [{ name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }],
    candidateBranches: [{ name: 'tasks-notices', role: 'native', settingsEntry: 'tasks', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }],
    candidateObservers: ['candidate:familiar'],
    candidateNotices: noticeNames.map((name) => `candidate:${name}`),
    replacementMap: [],
    ...over,
  }] });
  writeSet();
  // Six-subscriber Claude Code SessionStart does not admit at 20 s; measure at 30 s per Plan Amendment 2
  // with every latency bound from workload.json unchanged.
  const workload30s = join(f.root, 'workload-30s.json');
  const clearWorkload = structuredClone(workload);
  clearWorkload.qualification.outerMs = 30000;
  write(workload30s, clearWorkload);
  const runPilot = (targetOut) => spawnSync(process.execPath, [runner, '--candidate', fileURLToPath(new URL('../../..', import.meta.url)),
    '--baseline-manifest', setFile, '--workload', workload30s,
    '--output', targetOut, '--pilot'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: f.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const r = runPilot(out);
  const result = join(out, 'claude-code-SessionStart_clear', `${process.version}-pilot.json`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(result), true, r.stdout + r.stderr);
  assert.match(r.stdout, /pilot: every condition ran once and cleaned up/, r.stdout);
  const value = JSON.parse(readFileSync(result, 'utf8'));
  assert.equal(value.route.outerMs, 30000);
  for (const name of ['warm', 'cold', 'concurrent']) {
    for (const s of value.conditions[name].baseline) assert.deepEqual([s.ok, s.invocations, s.branches.map((b) => b.name)], [true, 0, ['lore-checkout-rules']], `${name} baseline`);
    for (const s of value.conditions[name].candidate) assert.deepEqual([s.ok, s.invocations, s.branches.map((b) => b.name)], [true, 7, ['candidate-relay', 'lore-checkout-rules', 'tasks-notices']], `${name} candidate`);
  }
  assert.equal(value.observers.length, 1);
  assert.equal(value.observers[0].invocation, 'candidate:familiar');
  assert.equal(value.observers[0].work, FIXTURE_WORK_SHA256);
  assert.equal(value.notices.length, 5);
  assert.deepEqual(value.candidateBranches, [{ name: 'tasks-notices', fixture: 'relay-fixture-native', work: FIXTURE_WORK_SHA256 }]);
  assert.equal(value.fixtures.candidate['tasks-notices'], FIXTURE_WORK_SHA256);
  assert.deepEqual(value.conditions.missing.map((s) => [s.ok, s.observed, s.fallback]), [[true, 'allow', false]]);
  assert.deepEqual(value.conditions.timeout.map((s) => s.cleanup), ['complete']);
  const failures = judge([value], clearWorkload).failures.join('\n');
  assert.match(failures, /needs a Node 22 and a development runtime run/);
  assert.doesNotMatch(failures, /inventory|relays|observer|notice|candidateBranch|fixture|replacement map/);

  // A candidate branch that drops the fixture work (e.g. /bin/true) fails the pilot instead of understating candidate cost.
  writeSet({ candidateBranches: [{ name: 'tasks-notices', role: 'native', settingsEntry: 'tasks', fixture: 'relay-fixture-native', argv: ['/bin/true'] }] });
  const fake = runPilot(join(f.root, 'out-fake'));
  assert.equal(fake.status, 1, fake.stdout + fake.stderr);
});
