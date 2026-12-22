import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateManifest } from '../../../scripts/hook-qualification/baseline.mjs';
import { renderTemplate } from '../../../scripts/hook-qualification/candidate-config.mjs';
import { loadSubscribers } from '../../../src/subscribers.js';

const freezer = fileURLToPath(new URL('../../../scripts/hook-qualification/freeze.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../../../scripts/hook-qualification/run.mjs', import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function setup(t, event, kind, matcher, nativeHooks, { deployedSchema = 2 } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-freeze-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'hq');
  mkdirSync(repo);
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (command, args) => spawnSync(command, args, { env, encoding: 'utf8' });
  const checked = (command, args) => {
    const result = run(command, args);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  };
  const git = (...args) => checked('git', ['-C', repo, ...args]);
  const write = (path, value) => {
    const bytes = `${JSON.stringify(value, null, 2)}\n`;
    writeFileSync(path, bytes);
    return sha(bytes);
  };
  git('init', '--quiet');
  assert.equal(git('rev-parse', '--show-toplevel'), repo);
  assert.equal(git('rev-parse', '--absolute-git-dir'), join(repo, '.git'));
  const settingsPath = 'settings.json';
  const settings = join(repo, settingsPath);
  const installed = join(root, 'installed relay');
  mkdirSync(join(installed, 'bin'), { recursive: true });
  mkdirSync(join(installed, 'src', 'fixture'), { recursive: true });
  const entry = join(installed, 'bin', 'relay.js');
  writeFileSync(entry, '/* deployed CLI */');
  writeFileSync(join(installed, 'src', 'fixture', 'index.js'), '/* deployed module */');
  // The deployed relay judges its own side: this stub reads one schema, whatever the checkout reads.
  writeFileSync(join(installed, 'src', 'index.js'), `
import { isAbsolute } from 'node:path';
export function validateSubscribers(v) {
  if (v.schema !== ${deployedSchema}) throw new Error('deployed relay reads schema ${deployedSchema}');
  if (v.schema === 3 && !v.searchPath.every((entry) => isAbsolute(entry))) throw new Error('searchPath needs absolute directories');
  return v;
}
export const matchSubscribers = (config, { kind }) => config.subscribers.filter((s) => s.kinds.includes(kind));
`);
  write(join(installed, 'package.json'), { version: '0.5.0', type: 'module' });

  const subscriber = (name) => ({ name, role: 'observer', registry: 'snapshot', kinds: [kind], argv: ['relay-fixture-observer'], timeoutMs: 1000 });
  const candidateConfig = (names) => ({ schema: 3, searchPath: ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'], subscribers: names.map(subscriber) });
  const config = (names) => (deployedSchema === 3 ? candidateConfig(names) : { schema: 2, subscribers: names.map(subscriber) });
  const liveConfig = join(root, 'installed subscribers.json');
  const configSha = write(liveConfig, { ...config(['familiar']), ...(deployedSchema === 3 ? { searchPath: ['/usr/bin'] } : {}) });
  const relay = { command: `'/usr/bin/node' '${entry}' hook --harness claude-code --outer-ms 60000 --subscribers '${liveConfig}' ${event}`, timeout: 60 };
  const hooks = [nativeHooks[0][0], relay, ...nativeHooks.slice(1).map(([command]) => command)]
    .map((hook) => ({ type: 'command', ...(typeof hook === 'string' ? { command: hook } : hook) }));
  const snapshot = join(root, 'active-settings.json');
  const snapshotOf = (routeHooks) => ({ hooks: { [event]: [{ matcher, hooks: routeHooks }] } });
  const liveSha256 = write(snapshot, snapshotOf(hooks));
  // The hq settings file holds the snapshot's hooks table; its other keys, such as effort, may differ.
  const liveOf = (routeHooks, effortLevel = 'high') => ({ ...snapshotOf(routeHooks), modelSettings: { 'claude-opus-5-5': { effortLevel } } });
  write(settings, liveOf(hooks));
  git('add', settingsPath);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
  const identity = { repository: 'hq', commit: git('rev-parse', 'HEAD'), path: settingsPath, blob: git('rev-parse', `HEAD:${settingsPath}`), liveSha256 };
  const identityFile = join(root, 'settings-identity.json');
  write(identityFile, identity);
  const sourceFile = join(root, 'settings-source.txt');
  writeFileSync(sourceFile, `${settings}\n`);

  const fixtureOutput = join(root, 'prepared');
  checked(process.execPath, [runner, '--prepare', '--output', fixtureOutput]);
  const branchNames = nativeHooks.flatMap(([, names]) => names);
  const nativeBranches = branchNames.map((name) => ({ name, role: 'native', migrates: name !== 'turn-pause',
    fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] }));
  const invocations = [['deployed-relay:familiar', 'familiar'], ...nativeBranches.filter((b) => b.migrates)
    .map(({ name }, i) => [name, `fixture-${i}`])];
  const candidate = { config: 'candidate.json', configSha256: write(join(root, 'candidate.json'), candidateConfig(invocations.map(([, name]) => name))) };
  const deployedName = `deployed-${event.toLowerCase()}.json`;
  write(join(root, deployedName), config(['familiar']));
  write(join(root, 'empty-deployed.json'), config([]));
  write(join(root, 'empty-candidate.json'), candidateConfig([]));
  const template = join(root, 'template.json');
  write(template, { schema: 1, manifests: [{ schema: 1, event, harness: 'claude-code', mode: 'interactive',
    baselineKind: 'deployed-relay-plus-native', fixture: 'fixture', payload: { hook_event_name: event },
    schedule: { kind: 'parallel', evidence: 'fixture' }, noSubscriber: { candidate: 'empty-candidate.json', deployed: 'empty-deployed.json' }, candidate,
    branches: [{ name: 'deployed-relay', role: 'deployed-relay', argv: [] }, ...nativeBranches.reverse()],
    replacementMap: invocations.map(([baseline, invocation]) => ({ baseline, invocation, candidate: `candidate:${invocation}` })) }] });

  const output = join(root, 'frozen');
  const freeze = (identityOption = '--settings-identity', identityPath = identityFile) => run(process.execPath, [freezer,
    '--snapshot', snapshot, '--template', template, '--hq', repo, '--version', '2.1.331',
    '--fixture', join(fixtureOutput, 'fixture'), '--output', output, identityOption, identityPath]);
  return { root, env, output, settings, snapshot, sourceFile, identity, freeze, write, snapshotOf, liveOf, hooks, configSha, deployedName, installed, entry, git };
}

// Donor-2's Stop: relay runs familiar, the claim guard and the refresh; turn-pause stays native.
const stop = [['~/hq/tools/turn-pause --harness claude-code Stop', ['turn-pause']]];
const start = [['~/ops/claude-sessionstart', ['claude-sessionstart.halt', 'claude-sessionstart.stale', 'claude-sessionstart.index-repair']],
  ['~/lore/claude-profile', ['claude-profile']], ['~/ops/capture-notice', ['capture-notice']]];

for (const [event, kind, matcher, nativeHooks] of [['Stop', 'turn-end', undefined, stop], ['SessionStart', 'session-start', 'startup|resume', start]]) {
  test(`freezes ${event} in settings order with private fixture configs`, async (t) => {
    const f = setup(t, event, kind, matcher, nativeHooks);
    const result = event === 'Stop' ? f.freeze('--settings-source', f.sourceFile) : f.freeze();
    assert.equal(result.status, 0, result.stderr);
    const file = join(f.output, `${event.toLowerCase()}-manifest.json`);
    const bytes = readFileSync(file);
    const set = JSON.parse(bytes);
    const [manifest] = set.manifests;
    validateManifest(manifest, { harness: 'claude-code', event });
    assert.equal(set.host, manifest.host);
    assert.deepEqual(manifest.branches.map((b) => b.name), [
      ...nativeHooks[0][1], 'deployed-relay', ...nativeHooks.slice(1).flatMap(([, names]) => names),
    ]);
    assert.deepEqual(manifest.settings, event === 'Stop' ? { ...f.identity, source: f.settings } : f.identity);
    assert.equal(manifest.deployed.outerMs, 60000);
    assert.equal(manifest.deployed.configSha256, f.configSha);
    assert.equal(sha(readFileSync(join(f.output, manifest.deployed.fileList))), manifest.deployed.packageSha256);
    assert.match(readFileSync(join(f.output, manifest.deployed.fileList), 'utf8'), /  src\/fixture\/index\.js\n/);
    assert.equal(result.stdout.trim(), `${sha(bytes)}  ${file}`);
    const configs = join(f.output, 'fixture', 'config');
    assert.equal(statSync(configs).mode & 0o7777, 0o700);
    for (const config of ['candidate.json', 'empty-candidate.json', f.deployedName, 'empty-deployed.json']) assert.equal(statSync(join(configs, config)).mode & 0o7777, 0o600);
    // The frozen candidate files are the templates themselves, which no relay loads; a rendered copy loads.
    for (const config of ['candidate.json', 'empty-candidate.json']) {
      const text = readFileSync(join(configs, config), 'utf8');
      assert.equal(text, readFileSync(join(f.root, config), 'utf8'));
      await assert.rejects(loadSubscribers({ subscribersPath: join(configs, config) }), { code: 'INVALID_CONFIG', message: /searchPath\[0\]/ });
      const rendered = join(f.root, 'rendered', config);
      mkdirSync(join(f.root, 'rendered'), { recursive: true, mode: 0o700 });
      writeFileSync(rendered, renderTemplate(text, { work: '/work', fixture: '/fixture' }), { mode: 0o600 });
      assert.equal((await loadSubscribers({ subscribersPath: rendered })).searchPath[0], '/work/bin');
    }
    assert.equal(manifest.candidate.configSha256, sha(readFileSync(join(configs, 'candidate.json'))));
    assert.notEqual(f.freeze().status, 0, 'a second freeze cannot overwrite the bundle');
    assert.deepEqual(readFileSync(file), bytes);
  });
}

test('freezes the template a deployed relay that reads schema 3 is measured with, checked as that relay would load it', (t) => {
  // Break caught: the deployed template read raw gives its relay the runner's placeholder directories, which it refuses.
  const f = setup(t, 'Stop', 'turn-end', undefined, stop, { deployedSchema: 3 });
  const result = f.freeze();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(f.output, 'fixture', 'config', f.deployedName), 'utf8'), readFileSync(join(f.root, f.deployedName), 'utf8'));
  const other = setup(t, 'Stop', 'turn-end', undefined, stop, { deployedSchema: 3 });
  other.write(join(other.root, other.deployedName), { schema: 2, subscribers: [] });
  assert.match(other.freeze().stderr, /deployed relay reads schema 3/);
});

test('freezes settings that changed outside the hooks table, recording the checkout only as context', (t) => {
  // Break caught: requiring a clean checkout or the frozen identity's commit refuses a changed effort level.
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  f.write(f.settings, f.liveOf(f.hooks, 'medium'));
  f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-am', 'effort');
  f.write(f.settings, f.liveOf(f.hooks, 'low'));
  f.git('add', 'settings.json');
  f.write(f.settings, f.liveOf(f.hooks, 'max'));
  const result = f.freeze();
  assert.equal(result.status, 0, result.stderr);
  const [manifest] = JSON.parse(readFileSync(join(f.output, 'stop-manifest.json'), 'utf8')).manifests;
  const commit = f.git('rev-parse', 'HEAD');
  assert.notEqual(commit, f.identity.commit);
  assert.deepEqual(manifest.settings, { ...f.identity, commit, blob: f.git('rev-parse', `${commit}:settings.json`) });
});

test('refuses a settings hooks table that differs from the snapshot, a stale identity and composition drift', (t) => {
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  const slower = f.hooks.map((hook) => hook.timeout === undefined ? hook : { ...hook, timeout: hook.timeout + 1 });
  f.write(f.settings, f.liveOf(slower));
  assert.match(f.freeze().stderr, /hq settings hooks table differs from the snapshot/);
  assert.match(f.freeze('--settings-source', f.sourceFile).stderr, /hq settings hooks table differs from the snapshot/);
  f.write(f.settings, f.liveOf(f.hooks.slice(1)));
  f.write(f.snapshot, f.snapshotOf(f.hooks.slice(1)));
  assert.match(f.freeze().stderr, /settings identity does not match the snapshot/);
  assert.match(f.freeze('--settings-source', f.sourceFile).stderr, /native composition/);
});

test('refuses a capture whose deployed package lacks the relay entry', (t) => {
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  unlinkSync(f.entry);
  const result = f.freeze();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deployed package is missing bin\/relay\.js/);
  assert.equal(existsSync(f.output), false);
});

test('the deployed side is judged by the captured deployed relay', (t) => {
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  const index = join(f.installed, 'src', 'index.js');
  writeFileSync(index, readFileSync(index, 'utf8').replace("if (v.schema !== 2) throw new Error('deployed relay reads schema 2')", "throw new Error('deployed validator')"));
  const result = f.freeze();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deployed validator/);
  assert.equal(existsSync(f.output), false);
});

test('a deployed package without the validators is refused', (t) => {
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  writeFileSync(join(f.installed, 'src', 'index.js'), 'export const other = 1;\n');
  const result = f.freeze();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the deployed relay exports no subscriber validator/);
  assert.equal(existsSync(f.output), false);
});

test('the freeze detects when a deployed guard acquires the addressed delivery purpose', (t) => {
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  const installed = join(f.root, 'installed subscribers.json');
  const config = JSON.parse(readFileSync(installed, 'utf8'));
  const subscriber = config.subscribers[0];
  subscriber.role = 'guard';
  delete subscriber.registry;
  f.write(join(f.root, f.deployedName), config);
  subscriber.purpose = 'addressed-delivery';
  f.write(installed, config);
  const result = f.freeze();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deployed subscriber composition differs/);
});

test('the addressed pilot distinguishes a missed first boundary from an eventual receipt', async () => {
  const { judgeAddressed } = await import('../../../scripts/hook-qualification/probes/addressed-judge.mjs');
  const id = '00000000-0000-4000-8000-000000000123', revision = 'abc';
  const sender = { agentId: 'claude-code:sender', process: { pid: 10, start: '1' } };
  const recipient = { agentId: 'claude-code:recipient', process: { pid: 11, start: '2' } };
  const route = { addressed: { sender, recipient, receivedAt: 19 } };
  const answer = { correlationId: id, body: { artifactRevision: revision }, from: recipient, to: sender };
  const consumed = { id, state: 'consumed', seq: 6, answer, route: { addressed: { ...route.addressed, consumedBy: sender } } };
  const facts = { pausedAt: 10, submitted: { question: { id, body: { artifact: { revision } } }, updatedAt: 11,
    route: { addressed: { sender, recipient } } },
    received: { id, seq: 4, route }, answered: { id, seq: 5, state: 'answered', answer, route },
    consumed, replayed: consumed, stops: [], requests: [] };
  const first = { session: recipient.agentId, handle: recipient.process, event: 'Stop', retry: false, started: 14, finished: { reply: { decision: 'block', reason: `get ${id}` }, finished: 15 } };
  const retry = { session: recipient.agentId, handle: recipient.process, event: 'Stop', retry: true, started: 21, finished: { reply: { decision: 'allow' }, finished: 22 } };
  assert.equal(judgeAddressed(facts).firstBoundary, 'unknown');
  assert.equal(judgeAddressed({ ...facts, stops: [first, retry] }).firstBoundary, 'unknown');
  const observed = { at: 16, messages: [{ role: 'user', content: first.finished.reply.reason }] };
  assert.equal(judgeAddressed({ ...facts, requests: [observed], stops: [first, retry] }).passed, true);
  assert.equal(judgeAddressed({ ...facts, requests: [observed], stops: [
    { ...first, finished: { reply: { decision: 'block', reason: 'Mandatory guard' }, finished: 15 } },
    { ...first, started: 16 },
    retry,
  ] }).firstBoundary, 'missed');
  assert.equal(judgeAddressed({ ...facts, requests: [{ ...observed, at: 13 }], stops: [first, retry] }).firstBoundary, 'unknown');
  assert.equal(judgeAddressed({ ...facts, requests: [{ ...observed, at: 20 }], stops: [
    first, { ...first, started: 16, finished: { ...first.finished, finished: 17 } }, retry,
  ] }).firstBoundary, 'unknown');
  assert.equal(judgeAddressed({ ...facts, requests: [observed], stops: [
    { ...first, handle: { ...recipient.process, start: '3' } }, retry,
  ] }).firstBoundary, 'unknown');
  assert.equal(judgeAddressed({ ...facts, requests: [observed], stops: [
    first, { ...first, event: 'UserPromptSubmit', started: 20 }, retry,
  ] }).passed, false);
  assert.equal(judgeAddressed({ ...facts, requests: [observed], stops: [first] }).passed, false);
});

test('negative pilot outcomes never qualify delivery and incomplete evidence never passes', async () => {
  const { pilotVerdict } = await import('../../../scripts/hook-qualification/probes/addressed-judge.mjs');
  const missed = { firstBoundary: 'missed', retryAllowed: false, receipt: false, preserved: false, passed: false };
  const complete = { failure: null, cleanupFailures: 0, casePassed: true };
  for (const scenario of ['service-absent', 'service-late', 'subscriber-overrun', 'competing-guard']) {
    const negative = pilotVerdict(scenario, missed, complete);
    assert.equal(negative.passed, true);
    assert.equal(negative.deliveryProof, false);
    assert.equal(pilotVerdict(scenario, { ...missed, firstBoundary: 'unknown' }, complete).passed, false);
  }
  assert.equal(pilotVerdict('trace-lost', { ...missed, preserved: true, firstBoundary: 'unknown' }, complete).passed, true);
  const delivered = { ...missed, firstBoundary: 'delivered', retryAllowed: true, receipt: true, preserved: true, passed: true };
  assert.equal(pilotVerdict('delivery', delivered, { ...complete, failure: 'interrupted' }).deliveryProof, false);
  assert.equal(pilotVerdict('delivery', delivered, { ...complete, cleanupFailures: 1 }).deliveryProof, false);
  assert.equal(pilotVerdict('delivery', delivered, complete).deliveryProof, true);
});

test('the addressed pilot recognizes the empty Claude Code composer without a shortcut footer', async () => {
  const { claudePromptReady } = await import('../../../scripts/hook-qualification/probes/addressed-judge.mjs');
  const pane = ['Claude Code v2.1.332', '▎ Auto mode is now Claude Code’s default permission mode.',
    '────────────────────────', '❯\u00a0', '────────────────────────', '  auto mode on (shift+tab to cycle)'].join('\n');
  assert.equal(claudePromptReady(pane), true);
  assert.equal(claudePromptReady('❯ 1. Accept the trust dialog'), false);
  assert.equal(claudePromptReady('Loading. Press ? for shortcuts.'), false);
});

test('the addressed pilot uses Manual mode and approves only its recorded fixture commands', async () => {
  const { claudeFixturePermissions } = await import('../../../scripts/hook-qualification/probes/addressed-judge.mjs');
  const command = '/bin/sh /evidence/run/work/hold.sh';
  const replies = [{ tool: 'Bash', input: { command, description: 'Hold unrelated work' } },
    { text: 'Unrelated work complete' }, { error: 400 }];
  assert.deepEqual(claudeFixturePermissions(replies), { defaultMode: 'default', allow: [`Bash(${command})`] });
});

test('the addressed pilot waits for the native SessionStart and exact published process', async () => {
  const { claudeSessionReady } = await import('../../../scripts/hook-qualification/probes/addressed-judge.mjs');
  const pane = '────────────────────────\n❯\u00a0\n────────────────────────';
  const process = { platform: 'linux', host: 'fixture', bootId: 'boot', pid: 36, start: '123' };
  const event = { label: 'recipient', session: 'claude-code:fixture', event: 'SessionStart',
    handle: process, finished: { status: 0 } };
  const agents = { [event.session]: { process } };
  assert.equal(claudeSessionReady(pane, 'recipient', [{ ...event, finished: null }], agents), false);
  assert.equal(claudeSessionReady(pane, 'recipient', [event], {}), false);
  assert.equal(claudeSessionReady(pane, 'recipient', [event], { [event.session]: { process: { ...process, start: '124' } } }), false);
  assert.equal(claudeSessionReady(pane, 'sender', [event], agents), false);
  assert.equal(claudeSessionReady(pane, 'recipient', [event], agents), true);
});

test('the addressed pilot confirms only the Manual choice at the Auto-mode startup dialog', async () => {
  const { claudeManualStartupKey } = await import('../../../scripts/hook-qualification/probes/addressed-judge.mjs');
  const heading = '  Make auto mode your default permission mode?';
  const yes = 'Yes, set auto mode as my default permission mode';
  const no = 'No, keep manual mode';
  assert.equal(claudeManualStartupKey(`${heading}\n  ❯ ${yes}\n    ${no}`), 'Down');
  assert.equal(claudeManualStartupKey(`${heading}\n    ${yes}\n  ❯ ${no}`), 'Enter');
  assert.equal(claudeManualStartupKey(`  ❯ ${yes}\n    ${no}`), null);
  assert.equal(claudeManualStartupKey(`${heading}\n    ${yes}\n    ${no}`), null);
  assert.equal(claudeManualStartupKey(`${heading}\n  ❯ ${yes}\n    Continue`), null);
});

// The donor Stop template with the addressed guard declared as the candidate's one addition.
const ADDRESSED = { name: 'addressed-delivery', role: 'guard', kinds: ['turn-end'], harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750, purpose: 'addressed-delivery' };
function declareAddition(f, subscribers = (list) => [...list, ADDRESSED]) {
  const templateFile = join(f.root, 'template.json'), candidateFile = join(f.root, 'candidate.json');
  const template = JSON.parse(readFileSync(templateFile, 'utf8')), candidate = JSON.parse(readFileSync(candidateFile, 'utf8'));
  candidate.subscribers = subscribers(candidate.subscribers);
  template.manifests[0].candidate.configSha256 = f.write(candidateFile, candidate);
  template.manifests[0].candidateOnly = 'candidate:addressed-delivery';
  f.write(templateFile, template);
}

test('a Stop template may declare the addressed guard as candidate-only work', (t) => {
  const f = setup(t, 'Stop', 'turn-end', undefined, stop);
  declareAddition(f);
  const result = f.freeze();
  assert.equal(result.status, 0, result.stderr);
  const [manifest] = JSON.parse(readFileSync(join(f.output, 'stop-manifest.json'), 'utf8')).manifests;
  assert.equal(validateManifest(manifest, { harness: 'claude-code', event: 'Stop' }).candidateOnly, 'candidate:addressed-delivery');
});

// The same template with a new notice declared as a candidate notice.
const NOTICE = { name: 'late-notice', role: 'notice', kinds: ['session-start'], harnesses: ['claude-code'], argv: ['relay-fixture-notice'], timeoutMs: 1000 };
function declareNotice(f) {
  const templateFile = join(f.root, 'template.json'), candidateFile = join(f.root, 'candidate.json');
  const template = JSON.parse(readFileSync(templateFile, 'utf8')), candidate = JSON.parse(readFileSync(candidateFile, 'utf8'));
  candidate.subscribers.push(NOTICE);
  template.manifests[0].candidate.configSha256 = f.write(candidateFile, candidate);
  template.manifests[0].candidateNotices = ['candidate:late-notice'];
  f.write(templateFile, template);
}

test('a template may declare a candidate notice, and the freeze refuses one the live deployment runs', async (t) => {
  await t.test('declared', (tt) => {
    const f = setup(tt, 'SessionStart', 'session-start', 'startup|resume', start);
    declareNotice(f);
    const result = f.freeze();
    assert.equal(result.status, 0, result.stderr);
    const [manifest] = JSON.parse(readFileSync(join(f.output, 'sessionstart-manifest.json'), 'utf8')).manifests;
    assert.deepEqual(validateManifest(manifest, { harness: 'claude-code', event: 'SessionStart' }).candidateNotices, ['candidate:late-notice']);
  });
  await t.test('already deployed', (tt) => {
    const f = setup(tt, 'SessionStart', 'session-start', 'startup|resume', start);
    declareNotice(f);
    // The live deployment and its fixture both run it, so only the declaration is wrong.
    for (const file of [join(f.root, 'installed subscribers.json'), join(f.root, f.deployedName)]) {
      const config = JSON.parse(readFileSync(file, 'utf8')); config.subscribers.push({ ...NOTICE, harnesses: undefined, argv: ['relay-fixture-observer'] }); f.write(file, config);
    }
    const result = f.freeze();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /deployed side already runs late-notice/);
    assert.equal(existsSync(f.output), false);
  });
});

// M2: candidateObservers is checked against live and deployed configs in freeze.mjs just like candidateNotices.
const OBSERVER = { name: 'late-observer', role: 'observer', registry: 'snapshot', kinds: ['session-start'], harnesses: ['claude-code'], argv: ['relay-fixture-observer'], timeoutMs: 1000 };
test('a template may declare a candidate observer, and the freeze refuses one the live deployment runs', async (t) => {
  const declareObserver = (f) => {
    const templateFile = join(f.root, 'template.json'), candidateFile = join(f.root, 'candidate.json');
    const template = JSON.parse(readFileSync(templateFile, 'utf8')), candidate = JSON.parse(readFileSync(candidateFile, 'utf8'));
    candidate.subscribers.push(OBSERVER);
    template.manifests[0].candidate.configSha256 = f.write(candidateFile, candidate);
    template.manifests[0].candidateObservers = ['candidate:late-observer'];
    f.write(templateFile, template);
  };
  await t.test('declared', (tt) => {
    const f = setup(tt, 'SessionStart', 'session-start', 'startup|resume', start);
    declareObserver(f);
    const result = f.freeze();
    assert.equal(result.status, 0, result.stderr);
    const [manifest] = JSON.parse(readFileSync(join(f.output, 'sessionstart-manifest.json'), 'utf8')).manifests;
    assert.deepEqual(validateManifest(manifest, { harness: 'claude-code', event: 'SessionStart' }).candidateObservers, ['candidate:late-observer']);
  });
  await t.test('already deployed', (tt) => {
    const f = setup(tt, 'SessionStart', 'session-start', 'startup|resume', start);
    declareObserver(f);
    for (const file of [join(f.root, 'installed subscribers.json'), join(f.root, f.deployedName)]) {
      const config = JSON.parse(readFileSync(file, 'utf8'));
      config.subscribers.push({ ...OBSERVER, harnesses: undefined });
      f.write(file, config);
    }
    const result = f.freeze();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /deployed side already runs late-observer/);
    assert.equal(existsSync(f.output), false);
  });
});

test('the freeze refuses a declared addition the configurations do not bear out', async (t) => {
  const deployedGuard = { name: 'addressed', role: 'guard', kinds: ['turn-end'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 1000 };
  const cases = [
    ['absent from the candidate', (f) => declareAddition(f, (list) => list), /the candidate config has no subscriber addressed-delivery/],
    ['followed by a Stop guard', (f) => declareAddition(f, (list) => [...list, ADDRESSED, { ...ADDRESSED, name: 'late', purpose: undefined, nativeEvents: undefined, argv: ['relay-fixture-guard'] }]), /last matching Claude Code Stop guard/],
    ['not the exact guard', (f) => declareAddition(f, (list) => [...list, { ...ADDRESSED, timeoutMs: 750, argv: ['relay', 'addressed', 'stop', 'now'] }]), /purpose addressed-delivery requires a guard matching a notice route/],
    ['already deployed', (f) => {
      declareAddition(f);
      for (const file of [join(f.root, 'installed subscribers.json'), join(f.root, f.deployedName)]) {
        const config = JSON.parse(readFileSync(file, 'utf8')); config.subscribers.push(deployedGuard); f.write(file, config);
      }
    }, /deployed side already runs the addressed guard as addressed/],
  ];
  for (const [name, change, pattern] of cases) {
    await t.test(name, (tt) => {
      const f = setup(tt, 'Stop', 'turn-end', undefined, stop);
      change(f);
      const result = f.freeze();
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, pattern);
      assert.equal(existsSync(f.output), false);
    });
  }
});

// ---- agy ----

const AGY_TEMPLATES = JSON.parse(readFileSync(fileURLToPath(new URL('../../../scripts/hook-qualification/agy-route-templates.json', import.meta.url)), 'utf8'));
const LORE = 'lore hook profile-notice', MINDFUL = 'mindful notice session-start', CLAIM_GUARD = 'tasks hook claim-guard';
// hq's subscriber composition for agy, in an order that is neither alphabetical nor grouped by event, with
// subscribers another event or harness selects; written with four-space indentation and no final newline,
// so any digest over a re-serialization differs from the digest of these bytes.
const agyComposition = () => ({ schema: 3, searchPath: ['/home/u/.local/bin', '/usr/bin', '/bin'], subscribers: [
  { name: 'mindful-notice', role: 'notice', kinds: ['session-start'], harnesses: ['agy'], argv: MINDFUL.split(' '), timeoutMs: 5000 },
  { name: 'familiar', role: 'observer', registry: 'snapshot', kinds: ['session-start', 'before-tool', 'turn-end'], argv: ['familiar', 'observe'], timeoutMs: 2000 },
  { name: 'claim-guard', role: 'guard', kinds: ['turn-end'], harnesses: ['agy'], nativeEvents: ['Stop'], argv: CLAIM_GUARD.split(' '), timeoutMs: 10000 },
  { name: 'claude-only', role: 'notice', kinds: ['session-start'], harnesses: ['claude-code'], argv: ['claude-notice'], timeoutMs: 1000 },
  { name: 'tool-watch', role: 'observer', registry: 'occurrence', kinds: ['before-tool'], harnesses: ['agy'], argv: ['tool-watch'], timeoutMs: 1000 },
  { name: 'lore-profile-notice', role: 'notice', kinds: ['session-start'], harnesses: ['agy'], argv: LORE.split(' '), timeoutMs: 5000 },
] });

// A synthetic hq checkout whose `local` is its own Git repository tracking harnesses/agy/hooks.json, a
// deployed relay package, the composition and a two-route template set. Every subprocess gets an
// environment built key by key, and git never reads the host's configuration.
function agySetup(t, { healing = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-freeze-agy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GEMINI_API_KEY: 'fake-gemini-key' };
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const run = (command, args, options = {}) => spawnSync(command, args, { env, encoding: 'utf8', ...options });
  const checked = (command, args, options) => {
    const result = run(command, args, options);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  };
  const hq = join(root, 'hq'), local = join(hq, 'local');
  const gitIn = (dir) => (...args) => checked('git', ['-C', dir, ...args], { env: gitEnv });
  const repo = (dir) => {
    mkdirSync(dir, { recursive: true });
    const git = gitIn(dir);
    git('init', '--quiet');
    assert.equal(git('rev-parse', '--show-toplevel'), dir);
    assert.equal(git('rev-parse', '--absolute-git-dir'), join(dir, '.git'));
    assert.equal(git('rev-parse', '--path-format=absolute', '--git-path', 'index'), join(dir, '.git', 'index'));
    return git;
  };
  const outer = repo(hq), inner = repo(local);
  const write = (path, value, format = (v) => `${JSON.stringify(v, null, 2)}\n`) => {
    mkdirSync(dirname(path), { recursive: true });
    const bytes = format(value);
    writeFileSync(path, bytes);
    return sha(bytes);
  };

  const installed = join(root, 'installed relay');
  mkdirSync(join(installed, 'bin'), { recursive: true });
  mkdirSync(join(installed, 'src'), { recursive: true });
  const entry = join(installed, 'bin', 'relay.js');
  writeFileSync(entry, '/* deployed CLI */');
  writeFileSync(join(installed, 'src', 'index.js'), `
export function validateSubscribers(v) { if (v.schema !== 2) throw new Error('deployed relay reads schema 2'); return v; }
export const matchSubscribers = (config, { kind }) => config.subscribers.filter((s) => s.kinds.includes(kind));
`);
  write(join(installed, 'package.json'), { version: '0.5.0', type: 'module' });
  const observer = (kinds) => ({ name: 'familiar', role: 'observer', registry: 'snapshot', kinds, argv: ['relay-fixture-observer'], timeoutMs: 1000 });
  const liveConfig = join(root, 'installed subscribers.json');
  const configSha = write(liveConfig, { schema: 2, subscribers: [observer(['session-start', 'turn-end'])] });

  const relayLine = (event) => `'/usr/bin/node' '${entry}' hook --harness agy --outer-ms 60000 --subscribers '${liveConfig}' ${event}`;
  const hooks = { hq: { enabled: true,
    SessionStart: [
      { type: 'command', command: `/home/u/.local/bin/agy-hook SessionStart --runtime /home/u/.local/share/relay/v0.6.0/node_modules/relay --delegate '${LORE}' --delegate '${MINDFUL}'` },
      { type: 'command', command: relayLine('SessionStart'), timeout: 60 },
    ],
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: relayLine('PreToolUse'), timeout: 60 }] }],
    Stop: [
      { type: 'command', command: `/home/u/.local/bin/agy-hook Stop --runtime /home/u/.local/share/relay/v0.5.0/node_modules/relay --guard '${CLAIM_GUARD}'` },
      { type: 'command', command: '/home/u/.local/bin/harness-state-refresh' },
      { type: 'command', command: relayLine('Stop'), timeout: 60 },
    ] } };
  const settingsPath = 'harnesses/agy/hooks.json';
  const live = join(local, settingsPath), snapshot = join(root, 'agy-hooks-snapshot.json');
  write(live, hooks);
  const liveSha256 = write(snapshot, hooks);
  inner('add', settingsPath);
  inner('commit', '--quiet', '-m', 'agy hooks');
  // The outer hq checkout has its own history, which never pins the agy file.
  writeFileSync(join(hq, 'README'), 'hq\n');
  outer('add', 'README');
  outer('commit', '--quiet', '-m', 'hq');

  const composition = join(root, 'composition.json');
  write(composition, agyComposition(), (v) => JSON.stringify(v, null, 4));
  const fixtureOutput = join(root, 'prepared');
  checked(process.execPath, [runner, '--prepare', '--output', fixtureOutput]);
  const templates = join(root, 'templates');
  for (const event of ['SessionStart', 'Stop']) write(join(templates, `deployed-${event.toLowerCase()}.json`), { schema: 2, subscribers: [observer([event === 'Stop' ? 'turn-end' : 'session-start'])] });
  write(join(templates, 'empty-deployed.json'), { schema: 2, subscribers: [] });
  write(join(templates, 'empty-candidate.json'), { schema: 3, searchPath: ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'], subscribers: [] });
  const native = (name, migrates) => ({ name, role: 'native', migrates, fixture: 'relay-fixture-native',
    argv: migrates ? ['@FIXTURE@/bin/relay-fixture-native'] : ['/bin/sh', '-c', "RELAY_PILOT_PPID_FILE=/dev/null '@FIXTURE@/bin/relay-fixture-native'"] });
  const route = (event, natives, pairs) => {
    const { payload, padField } = AGY_TEMPLATES.manifests.find((m) => m.event === event);
    return { schema: 1, harness: 'agy', mode: 'interactive', event, baselineKind: 'deployed-relay-plus-native', fixture: 'fixture', payload, padField,
      schedule: { kind: 'parallel', evidence: 'fixture schedule' }, noSubscriber: { candidate: 'empty-candidate.json', deployed: 'empty-deployed.json' },
      branches: [{ name: 'deployed-relay', role: 'deployed-relay', argv: [] }, ...natives],
      replacementMap: [['deployed-relay:familiar', 'candidate:familiar'], ...pairs].map(([baseline, candidate]) => ({ invocation: baseline, baseline, candidate })) };
  };
  const template = join(templates, 'agy-template.json');
  write(template, { schema: 1, manifests: [
    route('SessionStart', [...(healing ? [native('healing', false)] : []), native('lore', true), native('mindful', true)],
      [['lore', 'candidate:lore-profile-notice'], ['mindful', 'candidate:mindful-notice']]),
    route('Stop', [native('claim-guard', true), native('harness-state-refresh', false)], [['claim-guard', 'candidate:claim-guard']]),
  ] });
  const edit = (file, change, format) => { const value = JSON.parse(readFileSync(file, 'utf8')); change(value); write(file, value, format); };
  const editRoute = (event, change) => edit(template, (value) => change(value.manifests.find((m) => m.event === event)));
  const editComposition = (change) => edit(composition, change, (v) => JSON.stringify(v, null, 4));

  const output = join(root, 'frozen');
  const freeze = (overrides = {}) => {
    const options = { harness: 'agy', snapshot, 'settings-root': local, 'settings-path': settingsPath, composition, template,
      version: '1.6.1', fixture: join(fixtureOutput, 'fixture'), output, ...overrides };
    return run(process.execPath, [freezer, ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value])]);
  };
  return { root, hq, local, live, snapshot, composition, template, templates, output, settingsPath, liveSha256, configSha, hooks,
    freeze, write, edit, editRoute, editComposition, inner, outer, gitIn, repo, checked };
}

const frozenSet = (f) => {
  const file = join(f.output, 'agy-manifest.json'), bytes = readFileSync(file);
  return { file, bytes, set: JSON.parse(bytes) };
};
const refusedWith = (f, pattern, overrides) => {
  const result = f.freeze(overrides);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, pattern);
  assert.equal(existsSync(f.output), false);
};

test('agy: freezes SessionStart and Stop from the settings root, pinned at its own commit', (t) => {
  const f = agySetup(t);
  const result = f.freeze();
  assert.equal(result.status, 0, result.stderr);
  const { file, bytes, set } = frozenSet(f);
  assert.equal(result.stdout.trim(), `${sha(bytes)}  ${file}`);
  assert.deepEqual(set.manifests.map((m) => m.event), ['SessionStart', 'Stop']);
  const commit = f.inner('rev-parse', 'HEAD');
  assert.notEqual(commit, f.outer('rev-parse', 'HEAD'));
  for (const manifest of set.manifests) {
    validateManifest(manifest, { harness: 'agy', event: manifest.event });
    assert.equal(manifest.host, set.host);
    assert.deepEqual(manifest.settings, { repository: 'hq-local', commit, blob: f.inner('rev-parse', `HEAD:${f.settingsPath}`), path: f.settingsPath, liveSha256: f.liveSha256 });
    assert.equal(manifest.deployed.configSha256, f.configSha);
    assert.equal(manifest.deployed.outerMs, 60000);
    assert.deepEqual(manifest.bridge.program, '/home/u/.local/bin/agy-hook');
    const relay = manifest.branches.find((b) => b.role === 'deployed-relay');
    assert.deepEqual(relay.argv.slice(6), ['hook', '--harness', 'agy', '--outer-ms', '60000', '--subscribers', `@CONFIG@/deployed-${manifest.event.toLowerCase()}.json`, manifest.event]);
  }
  // File order: the bridge's branches (healing first, as the bridge heals before its notices), then the relay line.
  assert.deepEqual(set.manifests[0].branches.map((b) => b.name), ['healing', 'lore', 'mindful', 'deployed-relay']);
  assert.deepEqual(set.manifests[1].branches.map((b) => b.name), ['claim-guard', 'harness-state-refresh', 'deployed-relay']);
  assert.deepEqual(readFileSync(join(f.output, 'settings-snapshot.json')), readFileSync(f.snapshot));
});

test('agy: the digest is the sha256 of the full composition bytes, which the bundle keeps', (t) => {
  // Break caught: a digest over a re-serialization, one event's fixture or the template is not hq's admission key.
  const f = agySetup(t);
  assert.equal(f.freeze().status, 0);
  const { set } = frozenSet(f);
  const bytes = readFileSync(f.composition);
  assert.equal(set.composition.configDigest, sha(bytes));
  assert.notEqual(sha(`${JSON.stringify(JSON.parse(bytes), null, 2)}\n`), sha(bytes));
  assert.deepEqual(readFileSync(join(f.output, set.composition.file)), bytes);
  for (const manifest of set.manifests) assert.equal(manifest.candidate.sourceConfigSha256, sha(bytes));
});

test('agy: each derived fixture holds exactly its event subscribers, in file order, with its template hash', async (t) => {
  // Break caught: a fixture that takes another event's subscriber, or sorts or regroups them, measures other work.
  const f = agySetup(t);
  assert.equal(f.freeze().status, 0);
  const { set } = frozenSet(f);
  const expected = { SessionStart: ['mindful-notice', 'familiar', 'lore-profile-notice'], Stop: ['familiar', 'claim-guard'] };
  const standIns = { notice: 'relay-fixture-notice', observer: 'relay-fixture-observer', guard: 'relay-fixture-guard' };
  for (const manifest of set.manifests) {
    const path = join(f.output, 'fixture', 'config', manifest.candidate.config);
    const text = readFileSync(path, 'utf8'), fixture = JSON.parse(text);
    assert.equal(manifest.candidate.config, `candidate-${manifest.event.toLowerCase()}.json`);
    assert.equal(manifest.candidate.configSha256, sha(text));
    assert.deepEqual(fixture.subscribers.map((s) => s.name), expected[manifest.event]);
    assert.deepEqual(fixture.searchPath, ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin']);
    const source = agyComposition().subscribers;
    for (const subscriber of fixture.subscribers) {
      assert.deepEqual(subscriber, { ...source.find((s) => s.name === subscriber.name), argv: [standIns[subscriber.role]], timeoutMs: 1000 });
    }
    // The runner renders the template per run; the rendered copy loads.
    const rendered = join(f.root, `rendered-${manifest.candidate.config}`);
    writeFileSync(rendered, renderTemplate(text, { work: join(f.root, 'work'), fixture: join(f.output, 'fixture') }), { mode: 0o600 });
    assert.deepEqual((await loadSubscribers({ subscribersPath: rendered })).subscribers.map((s) => s.name), expected[manifest.event]);
  }
});

test('agy: the SessionStart manifest passes checkRetainedWork with three paired invocations', async (t) => {
  const { checkRetainedWork, workLists } = await import('../../../scripts/hook-qualification/baseline.mjs');
  const f = agySetup(t);
  assert.equal(f.freeze().status, 0);
  const [manifest] = frozenSet(f).set.manifests;
  const configs = join(f.output, 'fixture', 'config');
  const candidate = JSON.parse(renderTemplate(readFileSync(join(configs, manifest.candidate.config), 'utf8'), { work: '/work', fixture: '/fixture' }));
  const deployed = JSON.parse(readFileSync(join(configs, manifest.deployed.config), 'utf8'));
  const native = manifest.branches.filter((b) => b.role === 'native' && b.migrates !== false).map((b) => b.name);
  const lists = workLists({ deployed, candidate, native });
  assert.deepEqual(lists.baseline, ['deployed-relay:familiar', 'lore', 'mindful']);
  assert.equal(manifest.replacementMap.length, 3);
  checkRetainedWork(manifest, lists);
  assert.deepEqual(manifest.replacementMap.map((e) => [e.baseline, e.candidate]),
    [['deployed-relay:familiar', 'candidate:familiar'], ['lore', 'candidate:lore-profile-notice'], ['mindful', 'candidate:mindful-notice']]);
});

test('agy: a SessionStart manifest that pairs one invocation twice is refused', (t) => {
  // Break caught: a map that credits one candidate notice to two bridge delegates.
  const f = agySetup(t);
  f.editRoute('SessionStart', (m) => { m.replacementMap[2].candidate = 'candidate:lore-profile-notice'; });
  refusedWith(f, /the replacement map names a candidate invocation twice/);
});

test('agy: an unmapped candidate subscriber is refused', (t) => {
  const f = agySetup(t);
  f.editComposition((v) => { v.subscribers.push({ name: 'extra-observer', role: 'observer', registry: 'occurrence', kinds: ['session-start'], harnesses: ['agy'], argv: ['extra'], timeoutMs: 1000 }); });
  refusedWith(f, /candidate work does not match the replacement map \(missing none; unmapped candidate:extra-observer\)/);
});

test('agy: a hooks file with zero or two groups is refused', async (t) => {
  for (const [name, groups, pattern] of [['zero', {}, /expected exactly one group, found 0/], ['two', null, /expected exactly one group, found 2/]]) {
    await t.test(name, (tt) => {
      const f = agySetup(tt);
      f.write(f.snapshot, groups ?? { ...f.hooks, other: { enabled: true } });
      refusedWith(f, pattern);
    });
  }
});

test('agy: bridge delegates that differ from the candidate notices are refused', async (t) => {
  await t.test('a candidate notice runs another command', (tt) => {
    const f = agySetup(tt);
    f.editComposition((v) => { v.subscribers.find((s) => s.name === 'mindful-notice').argv = ['mindful', 'notice', 'other']; });
    refusedWith(f, /the SessionStart bridge delegates differ from the candidate's notices/);
  });
  await t.test('the bridge runs another delegate list', (tt) => {
    const f = agySetup(tt);
    const hooks = structuredClone(f.hooks);
    hooks.hq.SessionStart[0].command += " --delegate 'tasks hook halt-notice'";
    f.write(f.snapshot, hooks);
    f.write(f.live, hooks);
    refusedWith(f, /the SessionStart bridge line differs from the route map/);
  });
  await t.test('a delegate paired with the other notice', (tt) => {
    const f = agySetup(tt);
    f.editRoute('SessionStart', (m) => { m.replacementMap[1].candidate = 'candidate:mindful-notice'; m.replacementMap[2].candidate = 'candidate:lore-profile-notice'; });
    refusedWith(f, /SessionStart branch lore is paired with candidate:mindful-notice, not candidate:lore-profile-notice/);
  });
  await t.test('the Stop guard differs from the candidate guard', (tt) => {
    const f = agySetup(tt);
    f.editComposition((v) => { v.subscribers.find((s) => s.name === 'claim-guard').argv = ['tasks', 'hook', 'other-guard']; });
    refusedWith(f, /the Stop bridge guard differs from the candidate's guards/);
  });
});

test('agy: a settings path that resolves only in the outer hq repository is refused', async (t) => {
  await t.test('a settings root that is a directory of the outer repository', (tt) => {
    // Break caught: without the top-level check, git run in the subdirectory resolves the path in the outer repository.
    const f = agySetup(tt);
    const plain = join(f.hq, 'plain');
    f.write(join(plain, f.settingsPath), f.hooks);
    f.outer('add', 'plain');
    f.outer('commit', '--quiet', '-m', 'outer copy');
    refusedWith(f, /--settings-root must name the root of the Git repository that tracks the settings file/, { 'settings-root': plain });
  });
  await t.test('a settings file that links into the outer repository', (tt) => {
    const f = agySetup(tt);
    f.write(join(f.hq, f.settingsPath), f.hooks);
    f.outer('add', f.settingsPath);
    f.outer('commit', '--quiet', '-m', 'outer agy hooks');
    unlinkSync(f.live);
    symlinkSync(join('..', '..', '..', f.settingsPath), f.live);
    f.inner('add', f.settingsPath);
    f.inner('commit', '--quiet', '-m', 'link');
    refusedWith(f, /the settings file resolves outside the settings root/);
  });
  await t.test('a settings file the settings root does not track', (tt) => {
    const f = agySetup(tt);
    f.inner('rm', '--cached', '--quiet', f.settingsPath);
    f.inner('commit', '--quiet', '-m', 'untrack');
    refusedWith(f, /the settings path must name a committed regular file in the settings root/);
  });
  await t.test('a live table that differs from the snapshot', (tt) => {
    const f = agySetup(tt);
    const hooks = structuredClone(f.hooks);
    hooks.hq.Stop[2].timeout = 61;
    f.write(f.live, hooks);
    refusedWith(f, /the live agy hooks table differs from the snapshot/);
  });
});

test('agy: a route template whose native payload or pad field differs from agy-route-templates.json is refused', async (t) => {
  // Break caught: a measured input that the live run's decode never judged.
  for (const [name, change] of [
    ['payload', (m) => { m.payload.conversationId = 'another-conversation'; }],
    ['pad field', (m) => { m.padField = ['modelName']; }],
  ]) {
    await t.test(name, (tt) => {
      const f = agySetup(tt);
      f.editRoute('Stop', change);
      refusedWith(f, /the agy Stop template's native payload or pad field differs from agy-route-templates\.json/);
    });
  }
});

test('agy: one schedule kind on both events, serial included; the parallel-only check is Claude Code only', async (t) => {
  await t.test('serial', (tt) => {
    const f = agySetup(tt);
    for (const event of ['SessionStart', 'Stop']) f.editRoute(event, (m) => { m.schedule.kind = 'serial'; });
    const result = f.freeze();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(frozenSet(f).set.manifests.map((m) => m.schedule.kind), ['serial', 'serial']);
  });
  await t.test('mixed', (tt) => {
    const f = agySetup(tt);
    f.editRoute('Stop', (m) => { m.schedule.kind = 'serial'; });
    refusedWith(f, /the agy events have different schedule kinds/);
  });
});

test('agy: retained branches follow the composition', async (t) => {
  await t.test('without healing', (tt) => {
    const f = agySetup(tt, { healing: false });
    const result = f.freeze();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(frozenSet(f).set.manifests[0].branches.map((b) => b.name), ['lore', 'mindful', 'deployed-relay']);
  });
  await t.test('healing declared as migrating', (tt) => {
    const f = agySetup(tt);
    f.editRoute('SessionStart', (m) => { m.branches.find((b) => b.name === 'healing').migrates = true; });
    refusedWith(f, /the SessionStart template branches do not match the route map/);
  });
  await t.test('a retained line the composition also runs as a subscriber', (tt) => {
    const f = agySetup(tt);
    f.editComposition((v) => { v.subscribers.push({ name: 'harness-state-refresh', role: 'observer', registry: 'occurrence', kinds: ['turn-end'], harnesses: ['agy'], argv: ['harness-state-refresh'], timeoutMs: 1000 }); });
    refusedWith(f, /the composition runs harness-state-refresh as a subscriber, but the Stop route retains it natively/);
  });
  await t.test('a deployed native line the template does not retain', (tt) => {
    const f = agySetup(tt);
    f.editRoute('Stop', (m) => { m.branches = m.branches.filter((b) => b.name !== 'harness-state-refresh'); });
    refusedWith(f, /the Stop template branches do not match the route map/);
  });
});

test('SessionStart freeze accepts startup|resume|clear and rejects compact or mixed matchers', async (t) => {
  await t.test('startup|resume|clear', (tt) => {
    const f = setup(tt, 'SessionStart', 'session-start', 'startup|resume|clear', start);
    const result = f.freeze();
    assert.equal(result.status, 0, result.stderr);
    const [manifest] = JSON.parse(readFileSync(join(f.output, 'sessionstart-manifest.json'), 'utf8')).manifests;
    validateManifest(manifest, { harness: 'claude-code', event: 'SessionStart' });
  });
  for (const bad of ['startup|resume|clear|compact', 'compact', '*']) {
    await t.test(`rejects ${bad}`, (tt) => {
      const f = setup(tt, 'SessionStart', 'session-start', bad, start);
      const result = f.freeze();
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /SessionStart matcher or hook group differs from the route map/);
      assert.equal(existsSync(f.output), false);
    });
  }
  await t.test('rejects mixed startup|resume and startup|resume|clear groups', (tt) => {
    const f = setup(tt, 'SessionStart', 'session-start', 'startup|resume', start);
    const mixed = { hooks: { SessionStart: [
      { matcher: 'startup|resume', hooks: f.hooks.slice(0, 2) },
      { matcher: 'startup|resume|clear', hooks: f.hooks.slice(2) },
    ] } };
    const liveSha256 = f.write(f.snapshot, mixed);
    f.write(f.settings, { ...mixed, modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } });
    f.write(join(f.root, 'settings-identity.json'), { ...f.identity, liveSha256 });
    const result = f.freeze();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /SessionStart matcher or hook group differs from the route map/);
    assert.equal(existsSync(f.output), false);
  });
});
