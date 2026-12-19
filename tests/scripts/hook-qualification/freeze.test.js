import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateManifest } from '../../../scripts/hook-qualification/baseline.mjs';
import { renderCandidate } from '../../../scripts/hook-qualification/candidate-config.mjs';
import { loadSubscribers } from '../../../src/subscribers.js';

const freezer = fileURLToPath(new URL('../../../scripts/hook-qualification/freeze.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../../../scripts/hook-qualification/run.mjs', import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function setup(t, event, kind, matcher, nativeHooks) {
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
  // The deployed relay judges its own side: this stub reads schema 2 whatever the checkout reads.
  writeFileSync(join(installed, 'src', 'index.js'), `
export function validateSubscribers(v) { if (v.schema !== 2) throw new Error('deployed relay reads schema 2'); return v; }
export const matchSubscribers = (config, { kind }) => config.subscribers.filter((s) => s.kinds.includes(kind));
`);
  write(join(installed, 'package.json'), { version: '0.5.0', type: 'module' });

  const subscriber = (name) => ({ name, role: 'observer', registry: 'snapshot', kinds: [kind], argv: ['relay-fixture-observer'], timeoutMs: 1000 });
  const config = (names) => ({ schema: 2, subscribers: names.map(subscriber) });
  const candidateConfig = (names) => ({ schema: 3, searchPath: ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'], subscribers: names.map(subscriber) });
  const liveConfig = join(root, 'installed subscribers.json');
  const configSha = write(liveConfig, config(['familiar']));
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
      writeFileSync(rendered, renderCandidate(text, { work: '/work', fixture: '/fixture' }), { mode: 0o600 });
      assert.equal((await loadSubscribers({ subscribersPath: rendered })).searchPath[0], '/work/bin');
    }
    assert.equal(manifest.candidate.configSha256, sha(readFileSync(join(configs, 'candidate.json'))));
    assert.notEqual(f.freeze().status, 0, 'a second freeze cannot overwrite the bundle');
    assert.deepEqual(readFileSync(file), bytes);
  });
}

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
