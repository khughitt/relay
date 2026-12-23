import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeFixturePermissions, claudeManualStartupKey, claudePromptReady, claudeSessionReady, judgeAddressed, pilotVerdict } from '../../../../scripts/hook-qualification/probes/addressed-judge.mjs';
import { root, dir, load, scratch } from '../../../fixtures/qualification-probes.js';

test('the addressed pilot distinguishes a missed first boundary from an eventual receipt', async () => {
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
  const pane = ['Claude Code v2.1.332', '▎ Auto mode is now Claude Code’s default permission mode.',
    '────────────────────────', '❯\u00a0', '────────────────────────', '  auto mode on (shift+tab to cycle)'].join('\n');
  assert.equal(claudePromptReady(pane), true);
  assert.equal(claudePromptReady('❯ 1. Accept the trust dialog'), false);
  assert.equal(claudePromptReady('Loading. Press ? for shortcuts.'), false);
});

test('the addressed pilot uses Manual mode and approves only its recorded fixture commands', async () => {
  const command = '/bin/sh /evidence/run/work/hold.sh';
  const replies = [{ tool: 'Bash', input: { command, description: 'Hold unrelated work' } },
    { text: 'Unrelated work complete' }, { error: 400 }];
  assert.deepEqual(claudeFixturePermissions(replies), { defaultMode: 'default', allow: [`Bash(${command})`] });
});

test('the addressed pilot waits for the native SessionStart and exact published process', async () => {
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
  const heading = '  Make auto mode your default permission mode?';
  const yes = 'Yes, set auto mode as my default permission mode';
  const no = 'No, keep manual mode';
  assert.equal(claudeManualStartupKey(`${heading}\n  ❯ ${yes}\n    ${no}`), 'Down');
  assert.equal(claudeManualStartupKey(`${heading}\n    ${yes}\n  ❯ ${no}`), 'Enter');
  assert.equal(claudeManualStartupKey(`  ❯ ${yes}\n    ${no}`), null);
  assert.equal(claudeManualStartupKey(`${heading}\n    ${yes}\n    ${no}`), null);
  assert.equal(claudeManualStartupKey(`${heading}\n  ❯ ${yes}\n    Continue`), null);
});

// ---- the addressed Stop donor bundle ----

// A stand-in for hq's renderer: the donor's Stop owners at a given home, then the addressed guard.
const RENDERER = `import json, sys
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
home, relay_bin = args["--home"], args["--relay-bin-dir"]
template = json.load(open(__file__.rsplit("/", 2)[0] + "/relay/subscribers.donor-2.template.json"))
subs = [{**s, "argv": [part.replace("@HOME@", home) for part in s["argv"]]} for s in template["subscribers"]]
subs.append({"name": "addressed-delivery", "purpose": "addressed-delivery", "role": "guard", "harnesses": ["claude-code"],
  "kinds": ["turn-end"], "nativeEvents": ["Stop"], "argv": ["relay", "addressed", "stop"], "timeoutMs": 750})
json.dump({"schema": 3, "searchPath": [relay_bin, home + "/.local/bin", home + "/bin", home + "/.cargo/bin", "/usr/bin", "/bin"], "subscribers": subs}, sys.stdout, indent=2)
`;
const DONOR_TEMPLATE = { schema: 2, subscribers: [
  { name: 'familiar', role: 'observer', registry: 'snapshot', harnesses: ['claude-code', 'codex'], kinds: ['session-start', 'turn-end'], argv: ['env', '@HOME@/d/familiar/bin/familiar', 'observe'], timeoutMs: 2000 },
  { name: 'tasks-halt-notice', role: 'notice', harnesses: ['claude-code'], kinds: ['session-start'], argv: ['tasks', 'hook', 'halt-notice'], timeoutMs: 1000 },
  { name: 'tasks-claim-guard', role: 'guard', harnesses: ['claude-code'], kinds: ['turn-end'], argv: ['tasks', 'hook', 'claim-guard'], timeoutMs: 12000 },
  { name: 'harness-state-refresh', role: 'observer', registry: 'occurrence', harnesses: ['claude-code', 'codex'], kinds: ['turn-end'], argv: ['harness-state-refresh'], timeoutMs: 6000 },
] };
function gitRepo(path, files) {
  const env = { PATH: '/usr/bin:/bin', HOME: path, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => { const r = spawnSync('git', ['-C', path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  mkdirSync(path, { recursive: true });
  git('init', '--quiet');
  assert.equal(git('rev-parse', '--show-toplevel'), path);
  assert.equal(git('rev-parse', '--absolute-git-dir'), join(path, '.git'));
  for (const [file, text, mode] of files) { mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), text, { mode: mode ?? 0o644 }); }
  git('add', '-A'); git('commit', '--quiet', '-m', 'fixture');
  return { git, commit: git('rev-parse', 'HEAD') };
}
const program = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 }); return path; };

function donorInputs(t) {
  const base = realpathSync(scratch(t));
  const hq = join(base, 'hq'), familiar = join(base, 'familiar'), relay = join(base, 'relay');
  const hqRepo = gitRepo(hq, [['scripts/addressed-stop-candidate.py', RENDERER], ['relay/subscribers.donor-2.template.json', `${JSON.stringify(DONOR_TEMPLATE, null, 2)}\n`],
    ['harnesses/hook-routes.toml', 'search_path = []\n'], ['.githooks/harness-state-refresh', '#!/bin/sh\ncat >/dev/null\n', 0o755],
    ['justfile', 'setup:\n    git config core.hooksPath .githooks\n    mkdir -p local/codex/rules\n'], ['.gitignore', 'local/\n']]);
  const familiarRepo = gitRepo(familiar, [['bin/familiar', '#!/usr/bin/env node\n', 0o755], ['package.json', '{"name":"familiar"}\n'], ['package-lock.json', '{}\n'], ['.gitignore', 'node_modules\n']]);
  mkdirSync(join(familiar, 'node_modules'), { recursive: true }); writeFileSync(join(familiar, 'node_modules', '.package-lock.json'), '{"packages":{}}\n');
  const relayRepo = gitRepo(relay, [['bin/relay.js', '// relay\n'], ['src/index.js', 'export {};\n'], ['scripts/hook-qualification/run.mjs', '// runner\n'], ['package.json', '{}\n']]);
  const inputs = { relay, hq, renderer: hq, refresh: hq, familiar, node: process.execPath, ownerNode: process.execPath,
    claude: program(join(base, 'claude', 'versions', '2.1.999'), 'echo "2.1.999 (Claude Code)"'),
    tasks: program(join(base, 'cargo', 'tasks'), '[ "$1" = --version ] && echo "tasks 9.9.9"') };
  return { base, inputs, hqRepo, familiarRepo, relayRepo, output: join(base, 'bundle') };
}

test('a donor bundle pins every input and renders the four Stop subscribers at the sandbox paths', async (t) => {
  const { prepareDonorBundle, checkDonorBundle, DONOR_OUTER_MS } = await load('donor-bundle.mjs');
  const f = donorInputs(t);
  const manifest = prepareDonorBundle(f.inputs, f.output);
  assert.equal(manifest.identity.candidate.commit, f.relayRepo.commit);
  assert.equal(manifest.identity.renderer.commit, f.hqRepo.commit);
  assert.equal(manifest.identity.owners.familiar.commit, f.familiarRepo.commit);
  assert.match(manifest.identity.owners['tasks-claim-guard'].version, /tasks 9\.9\.9/);
  assert.match(manifest.identity.claude.version, /2\.1\.999/);
  const config = JSON.parse(readFileSync(join(f.output, manifest.config.path), 'utf8'));
  assert.equal(manifest.config.sha256, createHash('sha256').update(readFileSync(join(f.output, manifest.config.path))).digest('hex'));
  assert.deepEqual(manifest.config.stop, ['familiar', 'tasks-claim-guard', 'harness-state-refresh', 'addressed-delivery']);
  assert.equal(config.searchPath[0], '/evidence/run/bin');
  assert.deepEqual(config.subscribers.find((s) => s.name === 'familiar').argv, ['env', '/owners/d/familiar/bin/familiar', 'observe']);
  assert.equal(manifest.config.outerMs, DONOR_OUTER_MS);
  assert.ok(manifest.config.admittedMs >= 23000, `admits the owner limits (${manifest.config.admittedMs})`);
  assert.equal(readFileSync(join(f.output, 'fixture', 'hq', '.githooks', 'harness-state-refresh'), 'utf8'), '#!/bin/sh\ncat >/dev/null\n');
  // The refresh owner's checkout is set up by its own recipe, inside the clone only.
  assert.ok(statSync(join(f.output, 'fixture', 'hq', 'local', 'codex', 'rules')).isDirectory());
  assert.equal(spawnSync('git', ['-C', join(f.output, 'fixture', 'hq'), 'config', 'core.hooksPath'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).stdout.trim(), '.githooks');
  assert.equal(spawnSync('git', ['-C', f.inputs.hq, 'config', 'core.hooksPath'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).status, 1, 'the source checkout is untouched');
  assert.deepEqual(checkDonorBundle(f.output).identity, manifest.identity);
  assert.throws(() => prepareDonorBundle(f.inputs, f.output), /new bundle directory/);
});

test('a donor bundle refuses at preparation and at launch when any pinned input is missing or changed', async (t) => {
  const { prepareDonorBundle, checkDonorBundle } = await load('donor-bundle.mjs');
  const dirty = donorInputs(t);
  writeFileSync(join(dirty.inputs.familiar, 'bin', 'familiar'), '#!/usr/bin/env node\n// local edit\n');
  assert.throws(() => prepareDonorBundle(dirty.inputs, dirty.output), /familiar .*uncommitted/);
  const changes = [
    ['a newer tasks build', (f) => program(f.inputs.tasks, '[ "$1" = --version ] && echo "tasks 9.9.10"'), /owners\.tasks-claim-guard\.(sha256|version)/],
    ['a missing tasks binary', (f) => rmSync(f.inputs.tasks), /missing input tasks/],
    ['a newer familiar commit', (f) => { writeFileSync(join(f.inputs.familiar, 'package.json'), '{"name":"familiar","v":2}\n'); f.familiarRepo.git('commit', '-qam', 'newer'); }, /owners\.familiar\.commit/],
    ['changed familiar dependencies', (f) => writeFileSync(join(f.inputs.familiar, 'node_modules', '.package-lock.json'), '{"packages":{"x":{}}}\n'), /owners\.familiar\.dependencies/],
    ['another Claude Code', (f) => program(f.inputs.claude, 'echo "2.1.1000 (Claude Code)"'), /claude\.(sha256|version)/],
    ['a newer hq refresh', (f) => { writeFileSync(join(f.inputs.hq, '.githooks', 'harness-state-refresh'), '#!/bin/sh\nexit 0\n'); f.hqRepo.git('commit', '-qam', 'newer'); }, /renderer\.commit|refresh/],
    ['an edited rendered config', (f) => writeFileSync(join(f.output, 'fixture', 'stop.json'), '{}\n'), /config/],
    ['changed fixture state', (f) => writeFileSync(join(f.output, 'fixture', 'hq', 'extra'), 'x'), /fixture state/],
  ];
  for (const [name, change, pattern] of changes) {
    await t.test(name, (tt) => {
      const f = donorInputs(tt);
      prepareDonorBundle(f.inputs, f.output);
      change(f);
      assert.throws(() => checkDonorBundle(f.output), pattern);
    });
  }
});

test('a donor render without the exact four Stop subscribers, or that does not admit, is refused', async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const cases = [
    ['an owner missing from Stop', (template) => ({ ...template, subscribers: template.subscribers.filter((s) => s.name !== 'harness-state-refresh') }), /Stop subscribers/],
    ['owner limits that cannot fit', (template) => ({ ...template, subscribers: template.subscribers.map((s) => s.name === 'tasks-claim-guard' ? { ...s, timeoutMs: 600000 } : s) }), /timeoutMs|budget|admit/],
  ];
  for (const [name, edit, pattern] of cases) {
    await t.test(name, (tt) => {
      const f = donorInputs(tt);
      writeFileSync(join(f.inputs.hq, 'relay', 'subscribers.donor-2.template.json'), `${JSON.stringify(edit(DONOR_TEMPLATE), null, 2)}\n`);
      f.hqRepo.git('commit', '-qam', 'edit');
      assert.throws(() => prepareDonorBundle(f.inputs, f.output), pattern);
    });
  }
});

const sandbox = join(dir, 'addressed-sandbox.mjs');
const hasBwrap = spawnSync('sh', ['-c', 'command -v bwrap'], { env: { PATH: '/usr/bin:/bin' } }).status === 0;
const sandboxed = (args) => spawnSync(process.execPath, [sandbox, ...args], { encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });

test('the sandbox verifies the donor mounts even when the Tasks executable is in use', { skip: process.platform !== 'linux' || !hasBwrap }, async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const f = donorInputs(t);
  copyFileSync('/usr/bin/sleep', f.inputs.tasks);
  prepareDonorBundle(f.inputs, f.output);

  const busy = spawn(f.inputs.tasks, ['60'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin', HOME: f.base } });
  const finished = once(busy, 'exit');
  try {
    await once(busy, 'spawn');
    assert.equal(realpathSync(`/proc/${busy.pid}/exe`), f.inputs.tasks);
    const r = sandboxed(['preflight', '--donor', f.output]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const report = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.deepEqual(report.donor, { owners: 'read-only', config: 'read-only', refresh: '/evidence/donor/hq/.githooks/harness-state-refresh', fixture: 'writable', host: 'hidden' });
  } finally {
    busy.kill();
    await finished;
  }
});

test('the donor preflight identifies an inconclusive write probe by path and errno', { skip: process.platform !== 'linux' || !hasBwrap }, async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const f = donorInputs(t);
  const familiarPackage = join(f.inputs.familiar, 'package.json');
  rmSync(familiarPackage);
  symlinkSync('missing-dir/package.json', familiarPackage);
  f.familiarRepo.git('add', 'package.json');
  f.familiarRepo.git('commit', '-qm', 'fixture with missing package target');
  prepareDonorBundle(f.inputs, f.output);

  const r = sandboxed(['preflight', '--donor', f.output]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /\/owners\/d\/familiar\/package\.json/);
  assert.match(r.stderr, /ENOENT/);
});

test('a donor run refuses before launch and leaves a durable verdict', async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const cases = [
    ['a changed owner', (f) => program(f.inputs.tasks, '[ "$1" = --version ] && echo "tasks 9.9.10"'), /pinned input changed: owners\.tasks-claim-guard/],
    ['another candidate', () => {}, /bundle pins candidate .*, not this checkout/],
    ['no wall limit', () => {}, /--wall/, ['--wall']],
    ['a --claude path that does not exist', (f) => { f.claudeArg = join(f.base, 'no-such-claude'); }, /Claude Code binary/],
  ];
  for (const [name, change, pattern, drop = []] of cases) {
    await t.test(name, (tt) => {
      const f = donorInputs(tt);
      prepareDonorBundle(f.inputs, f.output);
      change(f);
      const out = join(f.base, 'evidence');
      const args = ['run', '--revision', 'f'.repeat(40), '--claude', f.claudeArg ?? f.inputs.claude, '--output', out, '--case', 'donor-delivery', '--donor', f.output, '--wall', '300']
        .filter((arg, i, all) => !drop.includes(arg) && !drop.includes(all[i - 1]));
      const r = sandboxed(args);
      assert.equal(r.status, 1, r.stdout);
      const verdict = JSON.parse(readFileSync(join(out, 'launch-refused.json'), 'utf8'));
      assert.equal(verdict.passed, false);
      assert.equal(verdict.scenario, 'donor-delivery');
      assert.match(verdict.reason, pattern);
      assert.deepEqual(readdirSync(out), ['launch-refused.json'], 'nothing ran');
    });
  }
});

test('the donor verdict needs a clean composition on every recipient Stop, familiar ownership and the real claim denial', async () => {
  const { judgeDonor, pilotVerdict } = await load('addressed-judge.mjs');
  const recipient = 'claude-code:11111111-1111-4111-8111-111111111111', sessionId = recipient.slice('claude-code:'.length);
  const stop = (retry, reply, diagnostics = []) => ({ session: recipient, event: 'Stop', retry, finished: { reply, diagnostics } });
  const familiar = { schema: 1, sessions: { [sessionId]: { sessionId, agentId: recipient, harness: 'claude-code' } } };
  const delivered = [stop(false, { decision: 'block', reason: 'get q' }), stop(true, { decision: 'allow' })];
  const facts = (over = {}) => ({ scenario: 'donor-delivery', stops: delivered, recipient, familiar, taskId: 'fx-abc123', refreshRan: true, ...over });
  assert.deepEqual(judgeDonor(facts()), { composition: true, familiarOwned: true, refreshRan: true, mandatory: null, passed: true });
  assert.equal(judgeDonor(facts({ refreshRan: false })).passed, false, 'refresh leaves its own record in the case clone');
  assert.equal(judgeDonor(facts({ stops: [stop(false, { decision: 'allow' }, ['SUBSCRIBER_FAILED: harness-state-refresh exited 1'])] })).composition, false);
  assert.equal(judgeDonor(facts({ stops: [stop(false, { decision: 'allow' }, ['familiar: ownership unproven'])] })).passed, false);
  assert.equal(judgeDonor(facts({ stops: [{ ...stop(false, null), finished: null }] })).composition, false, 'an unfinished Stop is not clean');
  assert.equal(judgeDonor(facts({ stops: [] })).composition, false, 'no Stop is no evidence');
  assert.equal(judgeDonor(facts({ stops: delivered.map((s) => ({ ...s, finished: { reply: s.finished.reply } })) })).composition, false, 'missing diagnostics are not clean');
  assert.equal(judgeDonor(facts({ familiar: null })).familiarOwned, false);
  assert.equal(judgeDonor(facts({ familiar: { sessions: { [sessionId]: { agentId: 'claude-code:other', harness: 'claude-code' } } } })).familiarOwned, false);
  // Competing: the first ordinary Stop is the real claim guard's denial, naming the held task.
  const competing = [stop(false, { decision: 'block', reason: 'This session holds fx-abc123; park or finish it.' }), stop(true, { decision: 'allow' }),
    stop(false, { decision: 'block', reason: 'get q' }), stop(true, { decision: 'allow' })];
  assert.equal(judgeDonor(facts({ scenario: 'donor-competing', stops: competing })).passed, true);
  assert.equal(judgeDonor(facts({ scenario: 'donor-competing', stops: [stop(false, { decision: 'block', reason: 'Fixture mandatory hold' }), ...competing.slice(1)] })).mandatory, false);
  // The case passes only when its flow's own proof and the donor evidence both pass.
  const proof = { firstBoundary: 'delivered', retryAllowed: true, receipt: true, preserved: true, passed: true };
  const clean = { failure: null, cleanupFailures: 0, casePassed: false };
  assert.equal(pilotVerdict('donor-delivery', proof, { ...clean, donor: judgeDonor(facts()) }).deliveryProof, true);
  assert.equal(pilotVerdict('donor-delivery', proof, { ...clean, donor: judgeDonor(facts({ familiar: null })) }).passed, false);
  assert.equal(pilotVerdict('donor-delivery', proof, { ...clean, donor: null }).passed, false);
  assert.equal(pilotVerdict('donor-competing', { ...proof, firstBoundary: 'missed', passed: false }, { ...clean, casePassed: true,
    donor: judgeDonor(facts({ scenario: 'donor-competing', stops: competing })) }).passed, true);
  assert.equal(pilotVerdict('delivery', proof, clean).passed, true, 'the one-guard cases are judged as before');
});

test('the traced hook command records the Stop around relay without loading the pilot driver or service', (t) => {
  // Break caught: a trace module that pulls in the driver makes every traced hook pay for the service, tmux and probe CLI.
  const path = scratch(t), log = join(path, 'modules.log'), config = join(path, 'subscribers.json');
  writeFileSync(config, '{"schema":3,"searchPath":[],"subscribers":[]}\n', { mode: 0o600 });
  const recorder = pathToFileURL(join(root, 'tests/fixtures/module-recorder.mjs')).href;
  const result = spawnSync(process.execPath, ['--import', recorder, join(dir, 'addressed-trace.mjs'), config, path, '20000', 'Stop', 'recipient'],
    { input: JSON.stringify({ session_id: 's', cwd: path, stop_hook_active: false }), encoding: 'utf8', timeout: 20000,
      env: { PATH: '/usr/bin:/bin', HOME: path, USER: 'relay-fixture', RELAY_STATE_DIR: join(path, 'state'), RELAY_MODULE_LOG: log } });
  assert.equal(result.status, 0, result.stderr);
  const records = (suffix) => readdirSync(path).filter((name) => name.endsWith(suffix)).map((name) => JSON.parse(readFileSync(join(path, name), 'utf8')));
  const [start] = records('.start.json'), [finish] = records('.finish.json');
  assert.deepEqual({ event: start.event, label: start.label, session: start.session, retry: start.retry },
    { event: 'Stop', label: 'recipient', session: 'claude-code:s', retry: false });
  assert.equal(finish.status, 0);
  assert.deepEqual(finish.reply, { decision: 'allow' });
  const loaded = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(loaded.some((url) => url.endsWith('/probes/addressed-judge.mjs')), 'the recorder saw the trace imports');
  for (const unrelated of ['/probes/addressed.mjs', '/probes/cli.mjs', '/live.mjs', '/src/serve/', '/src/index.js']) {
    assert.equal(loaded.some((url) => url.includes(unrelated)), false, `a traced hook must not load ${unrelated}`);
  }
});

test('a Stop trace keeps relay diagnostics and drops only the refusal reason relay also writes to stderr', async () => {
  const { relayDiagnostics } = await load('addressed-judge.mjs');
  const reason = 'This session holds fx-abc123.\nPark it or finish it.';
  assert.deepEqual(relayDiagnostics(`${reason}\n`, { decision: 'block', reason }, 2), []);
  assert.deepEqual(relayDiagnostics(`SUBSCRIBER_FAILED: familiar Stop exited 1\nfamiliar: ownership unproven\n${reason}\n`, { decision: 'block', reason }, 2),
    ['SUBSCRIBER_FAILED: familiar Stop exited 1', 'familiar: ownership unproven']);
  assert.deepEqual(relayDiagnostics(`${reason}\n`, { decision: 'allow' }, 0), reason.split('\n'), 'a reason-shaped line on an allowed Stop is a diagnostic');
  assert.deepEqual(relayDiagnostics('ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop UNAVAILABLE\n', { decision: 'allow' }, 0), ['ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop UNAVAILABLE']);
  assert.deepEqual(relayDiagnostics('', null, null), []);
  assert.equal(relayDiagnostics(`${'x'.repeat(900)}\n`.repeat(30), { decision: 'allow' }, 0).length, 20, 'bounded');
});

test('a judged competing case ends only after the recipient retry Stop that follows the later delivery finishes', async () => {
  const { laterRetryFinished, waitsForLaterRetry } = await load('addressed-judge.mjs');
  assert.equal(waitsForLaterRetry(true, undefined), true, 'plain donor-competing judges every recipient Stop');
  assert.equal(waitsForLaterRetry(true, 'service-late'), true);
  assert.equal(waitsForLaterRetry(false, 'service-late'), true);
  assert.equal(waitsForLaterRetry(false, undefined), false, 'the one-guard competing case is unchanged');
  const r = 'claude-code:recipient';
  const stop = (/** @type {number} */ started, /** @type {boolean} */ retry, /** @type {number|null} */ finished, session = r) =>
    ({ session, event: 'Stop', retry, started, finished: finished === null ? null : { finished } });
  const denied = stop(10, false, 11), retried = stop(12, true, 13), delivered = stop(20, false, 21);
  assert.equal(laterRetryFinished([denied, retried, delivered], r, 0), false, 'no retry after the delivery yet');
  assert.equal(laterRetryFinished([denied, retried, delivered, stop(22, true, null)], r, 0), false, 'a running retry is not finished');
  assert.equal(laterRetryFinished([denied, retried, delivered, stop(22, true, 23)], r, 0), true);
  assert.equal(laterRetryFinished([denied, retried, delivered, stop(22, true, 23, 'claude-code:sender')], r, 0), false, 'another session');
  assert.equal(laterRetryFinished([denied, retried], r, 0), false, 'no later Stop');
});

test('only the wired Stop carries the run binding; the other native events keep the pilot budget', async () => {
  const { hookOuterMs } = await load('addressed-judge.mjs');
  assert.equal(hookOuterMs('Stop', 600000), 600000, 'the donor Stop carries the deployed binding');
  for (const event of ['SessionStart', 'UserPromptSubmit', 'SessionEnd']) assert.equal(hookOuterMs(event, 600000), 20000, event);
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) assert.equal(hookOuterMs(event, 20000), 20000, `${event} in a one-guard case`);
});

test('a donor session home gets Familiar\'s own scheme and active theme from the pinned checkout', async (t) => {
  const { seedFamiliar } = await load('addressed-judge.mjs');
  const root = scratch(t), checkout = join(root, 'familiar'), home = join(root, 'home'), log = join(root, 'calls');
  mkdirSync(join(checkout, 'bin'), { recursive: true });
  mkdirSync(home);
  const launcher = join(checkout, 'bin', 'familiar');
  writeFileSync(launcher, `#!/bin/sh
printf '%s|%s\\n' "$HOME" "$*" >> ${JSON.stringify(log)}
[ -z "\${FAIL-}" ] || exit 3
mkdir -p "$HOME/.config/familiar"
`, { mode: 0o700 });
  const run = (/** @type {string} */ program, /** @type {string[]} */ args, /** @type {any} */ options) =>
    Promise.resolve({ code: spawnSync(program, args, { ...options, encoding: 'utf8' }).status });
  await seedFamiliar(home, launcher, run);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'),
    [`${home}|scheme set dark`, `${home}|theme add ${join(checkout, 'tests/fixtures/theme-pack')}`]);
  assert.equal(readFileSync(join(home, '.config/familiar/config.yaml'), 'utf8'), 'theme: fixture\n');
  mkdirSync(join(root, 'other'));
  const failing = (/** @type {string} */ program, /** @type {string[]} */ args, /** @type {any} */ options) => run(program, args, { ...options, env: { ...options.env, FAIL: '1' } });
  await assert.rejects(seedFamiliar(join(root, 'other'), launcher, failing), /fixture familiar scheme set failed/);
});

test('the combined donor faults require the exact denial, an untouched pending request and later native receipt', async () => {
  const { judgeDonor, pilotVerdict } = await load('addressed-judge.mjs');
  const recipient = 'claude-code:recipient', sender = 'claude-code:sender', id = 'question-id';
  const handle = { pid: 11, start: '2' }, taskId = 'fx-abc123', revision = 'pinned';
  const reason = 'The session holds fx-abc123. Park it or finish it.';
  const continuation = 'Inspect question-id';
  const route = { addressed: { sender: { agentId: sender }, recipient: { agentId: recipient, process: handle } } };
  const submitted = { id, seq: 1, updatedAt: 2, route, question: { id, body: { artifact: { revision } } } };
  const pending = { id, state: 'pending', seq: 1, route: { addressed: { ...route.addressed, attemptedAt: null, receivedAt: null } } };
  const received = { id, seq: 3, route: { addressed: { ...route.addressed, attemptedAt: 11, receivedAt: 14 } } };
  const answered = { id, seq: 4, state: 'answered', answer: { correlationId: id, from: { agentId: recipient },
    to: { agentId: sender }, body: { artifactRevision: revision } } };
  const stop = (started, retry, reply, diagnostics = []) => ({ session: recipient, handle, event: 'Stop', started, retry,
    finished: { reply, diagnostics, finished: started + 1 } });
  const familiar = { sessions: { recipient: { agentId: recipient, harness: 'claude-code' } } };
  const requests = [{ at: 5, messages: [reason] }, { at: 12, messages: [continuation] }];
  for (const [suffix, code] of [['service-absent', 'UNAVAILABLE'], ['service-late', 'DEADLINE'], ['subscriber-overrun', 'GUARD_FAILED']]) {
    const scenario = `donor-competing-${suffix}`;
    const first = stop(3, false, { decision: 'block', reason }, [`ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop ${code}`]);
    const stops = [stop(16, true, { decision: 'allow' }), first, stop(10, false, { decision: 'block', reason: continuation }),
      stop(6, true, { decision: 'allow' })];
    const delivery = { submitted, pending, received, answered, requests, lateQuery: true };
    const facts = { scenario, stops, recipient, taskId, familiar, refreshRan: true, delivery };
    const checked = judgeDonor(facts);
    assert.equal(checked.passed, true, scenario);
    assert.equal(checked.combinedFailure, true);
    assert.equal(pilotVerdict(scenario, { firstBoundary: 'missed' }, {
      failure: null, cleanupFailures: 0, casePassed: true, donor: checked,
    }).passed, true);
    assert.equal(judgeDonor({ ...facts, stops: stops.map((s) => s === first ? { ...first,
      finished: { ...first.finished, diagnostics: [] } } : s) }).passed, false, 'the injected failure must be observed');
    assert.equal(judgeDonor({ ...facts, stops: stops.map((s) => s === first ? { ...first,
      finished: { ...first.finished, diagnostics: [...first.finished.diagnostics, 'CONTAINMENT_FAILED'] } } : s) }).passed, false);
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, requests: [{ at: 5, messages: [taskId] }, requests[1]] } }).passed, false);
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, pending: { ...pending, route: { addressed: {
      ...pending.route.addressed, attemptedAt: 4 } } } } }).passed, false, 'a failed Stop cannot record an attempt');
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, requests: [requests[0]] } }).passed, false, 'later native receipt needs its own continuation');
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, answered: null } }).passed, false);
    if (suffix === 'service-late') assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, lateQuery: false } }).passed, false);
  }
});
