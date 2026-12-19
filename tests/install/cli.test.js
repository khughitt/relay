import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellQuote } from '../../src/install/hooks.js';
import { main } from '../../bin/relay.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cliEnv } from '../fixtures/cli-interaction.js';
import { bindingsFor } from '../../src/install/hooks.js';
import { COMMIT, VERSIONS, contractBlock, qualificationFor, registryRoutes } from '../fixtures/qualification.js';
import { appendObservation, readStore, storePath } from '../../src/qualification/index.js';
import { planHooks } from '../../src/install/hooks.js';
import { relayCopy } from '../fixtures/relay-copy.js';

const stream = () => ({ text: '', write(value, done) { this.text += value; done?.(); } });
test('install and rollback require their explicit inputs', async () => {
  for (const args of [['install'], ['install', '--harness', 'codex'], ['rollback'], ['rollback', '--artifact']]) {
    const out = stream(), err = stream();
    assert.equal(await main(args, { stdout: out, stderr: err }), 2);
    assert.match(err.text, /^relay: /);
  }
});

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'relay-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'relay'); await mkdir(dir, { mode: 0o700 });
  const file = join(dir, 'subscribers.json'); await writeFile(file, '{"schema":3,"searchPath":[],"subscribers":[]}\n', { mode: 0o600 });
  const target = join(root, 'hooks.json'); await writeFile(target, '{"hooks":{}}\n');
  const s = { root, dir, file, target };
  // Qualification for every default binding of a harness, bound to the subscriber file's bytes now.
  s.q = async (harness, version = VERSIONS[harness]) => {
    const path = join(root, `qualification-${harness}.json`);
    const configDigest = createHash('sha256').update(await readFile(s.file)).digest('hex');
    await writeFile(path, JSON.stringify(qualificationFor({ harness, version, configDigest, routes: registryRoutes(bindingsFor(harness)) })));
    return ['--qualification', path, '--session-mode', 'interactive'];
  };
  return s;
}
// An executable at a chosen path stands in for node: install runs only its --version, then writes the path.
async function fakeNode(dir, reports = 'v22.0.0') {
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'node'); await writeFile(file, `#!/bin/sh\nprintf '%s\\n' '${reports}'\n`, { mode: 0o700 });
  return file;
}
const quoted = (value) => shellQuote(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const commands = (artifact) => Object.values(JSON.parse(artifact.changes[0].after).hooks).flat().map((entry) => entry.hooks[0].command);
// In process, the installed harness version and relay commit are the test's own.
// Relay's state directory (and so the default contract store) is a scratch one, never the host's.
const isolated = await mkdtemp(join(tmpdir(), 'relay-install-state-'));
after(() => rm(isolated, { recursive: true, force: true }));
const isolatedEnv = { HOME: isolated, RELAY_STATE_DIR: join(isolated, 'state') };
const deps = { harnessVersion: (harness) => VERSIONS[harness], relayCommit: async () => ({ commit: COMMIT, source: 'test' }), env: isolatedEnv };
const install = (args, over = {}) => { const out = stream(), err = stream(); return main(args, { stdout: out, stderr: err, ...deps, ...over }).then((code) => ({ code, out: out.text, err: err.text })); };

test('install reads the subscriber file with the runtime checks and writes its path', async (t) => {
  const s = await scratch(t);
  const ok = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, ...await s.q('codex')]);
  assert.equal(ok.code, 0, ok.err);
  const artifact = JSON.parse(ok.out);
  assert.match(artifact.changes[0].after, new RegExp(`--subscribers '${s.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' PreToolUse`));
  const relative = await install(['install', '--harness', 'codex', '--subscribers', 'relay/subscribers.json', '--target', s.target]);
  assert.equal(relative.code, 1); assert.match(relative.err, /INVALID_CONFIG: subscriber config path must be absolute/);
});

test('plain Claude install reports malformed dispatch and ask hooks without changing the target', async (t) => {
  const s = await scratch(t);
  const args = ['install', '--harness', 'claude-code', '--subscribers', s.file, '--target', s.target, ...await s.q('claude-code')];
  const ask = { hooks: [{ type: 'command', command: 'relay ask --harness claude-code PostToolUse' }] };
  for (const [hooks, message] of [
    [{ SessionStart: {} }, 'hooks.SessionStart must be an array'],
    [{ PostToolUse: {} }, 'hooks.PostToolUse must be an array'],
    [{ PostToolUse: null }, 'hooks.PostToolUse must be an array'],
    [{ PostToolUse: [ask, ask] }, 'duplicate relay ask writer for PostToolUse'],
  ]) {
    const text = JSON.stringify({ hooks });
    await writeFile(s.target, text);
    const result = await install(args);
    assert.equal(result.code, 1, result.out);
    assert.equal(JSON.parse(result.err).error.detail, `INVALID_CONFIG: ${message}`);
    assert.equal(await readFile(s.target, 'utf8'), text);
  }
});

test('install refuses a subscriber file the hook would refuse at runtime', async (t) => {
  const s = await scratch(t);
  const cases = [
    ['0644 file', async () => chmod(s.file, 0o644), /0600 regular file in a 0700 directory/],
    ['0755 directory', async () => { await chmod(s.file, 0o600); await chmod(s.dir, 0o755); }, /0600 regular file in a 0700 directory/],
    ['symlink', async () => { await chmod(s.dir, 0o700); await symlink(s.file, join(s.dir, 'link.json')); s.file = join(s.dir, 'link.json'); }, /0600 regular file in a 0700 directory/],
    ['missing', async () => { s.file = join(s.dir, 'none.json'); }, /does not exist/],
    ['invalid JSON', async () => { s.file = join(s.dir, 'subscribers.json'); await writeFile(s.file, '{broken', { mode: 0o600 }); }, /JSON/],
  ];
  for (const [name, arrange, expected] of cases) {
    await arrange();
    const r = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target]);
    assert.equal(r.code, 1, name); assert.equal(r.out, '', name);
    const error = JSON.parse(r.err).error; // install defaults to --json output, so its failures are the {kind, detail} envelope
    assert.equal(error.kind, 'install_failed', name); assert.match(error.detail, /^INVALID_CONFIG: /, name); assert.match(error.detail, expected, name);
  }
});

async function askInstall(t) {
  const s = await scratch(t), bin = join(s.root, 'bin'), evidence = join(s.root, 'evidence.json');
  await mkdir(bin);
  // A separately installed copy whose npm lock names its commit, so install can bind qualification to it.
  const relay = await relayCopy(join(s.root, 'prefix'), COMMIT);
  await writeFile(evidence, await readFile(new URL('../../docs/evidence/claude-code-answer-routes.json', import.meta.url)));
  const claude = join(bin, 'claude');
  await writeFile(claude, '#!/bin/sh\nprintf "%s\\n" "2.1.332 (Claude Code)"\n', { mode: 0o700 });
  // An explicit, unversioned node keeps the run's stderr free of the versioned-path warning
  // on a host whose own node lives under a version manager.
  const node = await fakeNode(join(s.root, 'stable'));
  const args = ['install', '--harness', 'claude-code', '--subscribers', s.file, '--target', s.target, '--node', node, ...await s.q('claude-code', '2.1.332'), '--evidence', evidence, '--with', 'ask'];
  return { ...s, bin, evidence, claude, args, run: (argv = args) => spawnSync(process.execPath, [relay, ...argv], {
    encoding: 'utf8', env: cliEnv({ stateDir: s.dir }, { PATH: bin }), timeout: 10000, killSignal: 'SIGKILL' }) };
}

test('install --with ask plans, applies and rolls back only a fixture settings file', async (t) => {
  const s = await askInstall(t), before = await readFile(s.target, 'utf8');
  const planned = s.run();
  assert.equal(planned.status, 0, planned.stderr);
  const artifact = JSON.parse(planned.stdout), hooks = JSON.parse(artifact.changes[0].after).hooks;
  assert.match(hooks.PreToolUse.find((row) => row.matcher === 'AskUserQuestion').hooks[0].command,
    / ask --harness claude-code --handback PreToolUse$/);
  assert.match(hooks.PostToolUse[0].hooks[0].command, / ask --harness claude-code PostToolUse$/);
  assert.equal(await readFile(s.target, 'utf8'), before);
  const file = join(s.root, 'artifact.json'), applied = s.run([...s.args, '--apply', '--artifact', file]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(await readFile(s.target, 'utf8'), artifact.changes[0].after);
  const rollback = s.run(['rollback', '--artifact', file]);
  assert.deepEqual([rollback.status, rollback.stdout, rollback.stderr], [0, '', '']);
  assert.equal(await readFile(s.target, 'utf8'), before);
});

test('install --with ask refuses missing Claude, mismatched version and insufficient evidence', async (t) => {
  const s = await askInstall(t), before = await readFile(s.target, 'utf8');
  await rm(s.claude);
  const missing = s.run();
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(JSON.parse(missing.stderr).error.detail, /^HARNESS_UNAVAILABLE/);
  await writeFile(s.claude, '#!/bin/sh\nprintf "%s\\n" "2.2.0 (Claude Code)"\n', { mode: 0o700 });
  await s.q('claude-code', '2.2.0'); // the dispatch routes qualify at 2.2.0, so the stale ask-route evidence is what refuses
  const mismatch = s.run();
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(JSON.parse(mismatch.stderr).error.detail, /^UNSUPPORTED_BINDING: .*2\.1\.332.*2\.2\.0/);
  await writeFile(s.claude, '#!/bin/sh\nprintf "%s\\n" "2.1.332 (Claude Code)"\n', { mode: 0o700 });
  await s.q('claude-code', '2.1.332');
  await writeFile(s.evidence, JSON.stringify({ schema: 1, harness: 'claude-code', version: '2.1.332', probes: [], routes: [] }));
  const unsupported = s.run();
  assert.equal(unsupported.status, 1, unsupported.stderr);
  assert.match(JSON.parse(unsupported.stderr).error.detail, /^UNSUPPORTED_BINDING/);
  assert.equal(await readFile(s.target, 'utf8'), before);
});

test('install --with is restricted to ask on claude-code', async (t) => {
  const s = await askInstall(t);
  {
    const args = [...s.args]; args[args.indexOf('--harness') + 1] = 'codex';
    const r = s.run(args);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--with ask.*claude-code/);
  }
  for (const args of [[...s.args, '--with', 'ask'], s.args.slice(0, -1), [...s.args.slice(0, -1), 'bogus']]) {
    assert.equal(s.run(args).status, 2, args.join(' '));
  }
});

test('Claude version failures emit only the formatted install error', async (t) => {
  const s = await askInstall(t), before = await readFile(s.target, 'utf8');
  await writeFile(s.claude, '#!/bin/sh\nprintf "%s\\n" "raw version failure" >&2\nexit 3\n', { mode: 0o700 });
  const failed = s.run();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.doesNotThrow(() => JSON.parse(failed.stderr));
  const error = JSON.parse(failed.stderr).error;
  assert.equal(error.kind, 'install_failed');
  assert.match(error.detail, /^HARNESS_UNAVAILABLE/);
  assert.doesNotMatch(failed.stderr, /raw version failure/);
  const pretty = s.run(['--pretty', ...s.args]);
  assert.equal(pretty.status, 1);
  assert.match(pretty.stderr, /^relay: HARNESS_UNAVAILABLE: [^\n]+\n$/);
  assert.doesNotMatch(pretty.stderr, /raw version failure/);
  assert.equal(await readFile(s.target, 'utf8'), before);
});

test('successful Claude version checks do not leak subprocess stderr', async (t) => {
  const s = await askInstall(t), before = await readFile(s.target, 'utf8');
  await writeFile(s.claude, '#!/bin/sh\nprintf "%s\\n" "raw version success" >&2\nprintf "%s\\n" "2.1.332 (Claude Code)"\n', { mode: 0o700 });
  const success = s.run();
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, '');
  assert.equal(JSON.parse(success.stdout).harness, 'claude-code');
  assert.equal(await readFile(s.target, 'utf8'), before);
});

test('install --node names that node in every command it writes, for both harnesses', async (t) => {
  const s = await scratch(t), node = await fakeNode(join(s.root, "o'stable"));
  for (const harness of ['claude-code', 'codex']) {
    const r = await install(['install', '--harness', harness, '--subscribers', s.file, '--target', s.target, '--node', node, ...await s.q(harness)]);
    assert.equal(r.code, 0, r.err); assert.equal(r.err, '', harness);
    const written = commands(JSON.parse(r.out));
    assert.ok(written.length > 0, harness);
    for (const command of written) assert.match(command, new RegExp(`^${quoted(node)} `), harness);
  }
});

test('install refuses a --node that is not an absolute path to an executable file', async (t) => {
  const s = await scratch(t), node = await fakeNode(join(s.root, 'stable'));
  const plain = join(s.root, 'plain'); await writeFile(plain, '', { mode: 0o600 });
  const cases = [['relative', 'bin/node', /--node must be an absolute path/], ['missing', join(s.root, 'none'), /--node .*does not exist/],
    ['not executable', plain, /--node .*not an executable file/], ['directory', s.root, /--node .*not an executable file/]];
  for (const [name, value, expected] of cases) {
    const r = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', value]);
    assert.equal(r.code, 2, name); assert.equal(r.out, '', name); assert.match(r.err, expected, name);
  }
  // The written node runs relay, so it must meet relay's own engines floor.
  const old = await fakeNode(join(s.root, 'old'), 'v18.19.0'), other = await fakeNode(join(s.root, 'other'), 'Python 3.13.1');
  for (const [name, value, expected] of [['below the floor', old, /--node .* is Node v18\.19\.0; relay needs >=22/], ['not node', other, /--node .* does not report a Node version/]]) {
    const r = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', value]);
    assert.equal(r.code, 2, name); assert.equal(r.out, '', name); assert.match(r.err, expected, name);
  }
  const failing = join(s.root, 'failing', 'node'); await mkdir(join(s.root, 'failing')); await writeFile(failing, '#!/bin/sh\nexit 3\n', { mode: 0o700 });
  const failed = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', failing]);
  assert.equal(failed.code, 2); assert.match(failed.err, /--node .* --version failed: exit 3/);
  const prerelease = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', await fakeNode(join(s.root, 'nightly'), 'v24.0.0-nightly20250101abcdef'), ...await s.q('codex')]);
  assert.equal(prerelease.code, 0, prerelease.err);
  if (process.getuid?.() !== 0) {
    const sealed = join(s.root, 'sealed'), hidden = await fakeNode(sealed);
    await chmod(sealed, 0o000);
    try {
      const r = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', hidden]);
      assert.equal(r.code, 2, r.err); assert.match(r.err, /--node .* cannot be inspected/);
    } finally { await chmod(sealed, 0o700); }
  }
  const opencode = await install(['install', '--harness', 'opencode', '--subscribers', s.file, '--config-dir', s.dir, '--node', node]);
  assert.equal(opencode.code, 2);
  assert.equal((await install(['install', '--harness', 'codex', '--subscribers', s.file, '--config-dir', s.dir])).code, 2);
});

test('install warns when the node it writes lives in one version\'s directory, and still plans', async (t) => {
  const s = await scratch(t);
  for (const [dir, manager] of [[join(s.root, '.nvm/versions/node/v26.5.0/bin'), 'nvm or n'], [join(s.root, 'opt/homebrew/Cellar/node/26.5.0/bin'), 'Homebrew']]) {
    const node = await fakeNode(dir);
    for (const format of [[], ['--pretty']]) {
      const r = await install([...format, 'install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', node, ...await s.q('codex')]);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.err.split('\n').filter(Boolean).length, 1, r.err);
      assert.match(r.err, new RegExp(`^relay: warning: node path ${node.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is managed by ${manager};`));
      assert.match(r.err, /stop running, silently, when that version is removed/); assert.match(r.err, /--node/);
    }
  }
});

test('a failed apply leaves its one error envelope on stderr, without the versioned-path warning', async (t) => {
  const s = await scratch(t), node = await fakeNode(join(s.root, '.nvm/versions/node/v26.5.0/bin'));
  const r = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', node, ...await s.q('codex'), '--apply', '--artifact', join(s.root, 'missing', 'artifact.json')]);
  assert.equal(r.code, 1, r.err); assert.equal(r.out, '');
  assert.equal(JSON.parse(r.err).error.kind, 'install_failed');
});

test('a Codex target not named hooks.json refuses with INVALID_CONFIG naming the requirement', async (t) => {
  const s = await scratch(t), target = join(s.root, 'hooks2.json');
  await writeFile(target, '{"hooks":{}}\n');
  const args = ['install', '--harness', 'codex', '--subscribers', s.file, '--target', target];
  const json = await install(args);
  assert.deepEqual([json.code, json.out], [1, '']);
  const error = JSON.parse(json.err).error;
  assert.equal(error.kind, 'install_failed');
  assert.match(error.detail, /^INVALID_CONFIG: Codex --target must be an absolute path ending in \/hooks\.json/);
  assert.ok(error.detail.includes(target), error.detail);
  const pretty = await install(['--pretty', ...args]);
  assert.deepEqual([pretty.code, pretty.out], [1, '']);
  assert.match(pretty.err, /^relay: INVALID_CONFIG: Codex --target must be an absolute path ending in \/hooks\.json/);
});

test('rollback on a drifted target names the code and path in both output modes', async (t) => {
  const s = await scratch(t), file = join(s.root, 'artifact.json');
  const applied = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, ...await s.q('codex'), '--apply', '--artifact', file]);
  assert.equal(applied.code, 0, applied.err);
  await writeFile(s.target, '{"hooks":{},"edited":true}\n');
  const expected = `TARGET_DRIFT: target drift: ${s.target} matches neither image; rollback expected its after image`;
  const json = await install(['--json', 'rollback', '--artifact', file]);
  assert.deepEqual([json.code, json.out, JSON.parse(json.err)], [1, '', { error: { kind: 'rollback_failed', detail: expected } }]);
  const pretty = await install(['rollback', '--artifact', file]);
  assert.deepEqual([pretty.code, pretty.out, pretty.err], [1, '', `relay: ${expected}\n`]);
  assert.equal(await readFile(s.target, 'utf8'), '{"hooks":{},"edited":true}\n');
});

test('rollback of a malformed artifact file names INVALID_ARTIFACT and the file', async (t) => {
  const s = await scratch(t), file = join(s.root, 'artifact.json');
  await writeFile(file, '{"schema": 1,');
  const json = await install(['--json', 'rollback', '--artifact', file]);
  assert.deepEqual([json.code, json.out], [1, '']);
  const error = JSON.parse(json.err).error;
  assert.equal(error.kind, 'rollback_failed');
  assert.match(error.detail, /^INVALID_ARTIFACT: invalid artifact: /);
  assert.ok(error.detail.includes(file), error.detail);
});

// The CLI on its own build: a record keyed to the commit this CLI derives (the test's own), merged
// with the host contract store under relay's state directory.
test('install admits on the record, warns once per carried route, and refuses a drift the host store observed', async (t) => {
  const s = await scratch(t), env = { HOME: s.root, RELAY_STATE_DIR: join(s.root, 'state') };
  const configDigest = createHash('sha256').update(await readFile(s.file)).digest('hex'), record = join(s.root, 'record.json');
  const routes = registryRoutes(bindingsFor('codex').filter((b) => b.event === 'SessionStart'));
  await writeFile(record, JSON.stringify(qualificationFor({ harness: 'codex', version: '0.167.2', configDigest, routes })));
  const node = await fakeNode(join(s.root, 'stable'));
  const args = ['--pretty', 'install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', node, '--event', 'SessionStart', '--qualification', record, '--session-mode', 'interactive'];
  const at = (version) => ({ env, harnessVersion: () => version });
  const exact = await install(args, at('0.167.2'));
  assert.deepEqual([exact.code, exact.err], [0, ''], exact.err);
  const carried = await install(args, at('0.168.0'));
  assert.equal(carried.code, 0, carried.err);
  assert.deepEqual(carried.err.split('\n').filter(Boolean), ['relay: warning: route (codex,SessionStart,registry,600000) at codex 0.168.0 interactive is admitted on carried evidence: '
    + 'selection from 0.167.2 (2026-12-01T00:00:00Z), decode from 0.167.2 (2026-12-01T00:00:00Z), nativeReply from 0.167.2 (2026-12-01T00:00:00Z), '
    + 'liveDelivery from 0.167.2 (2026-12-01T00:00:00Z), outerFailure from 0.167.2 (2026-12-01T00:00:00Z); the contract probe has not observed these checks at this version']);
  const drift = contractBlock({ harness: 'codex', version: '0.168.0', routes, at: '2026-12-04T00:00:00Z' });
  drift.routes[0].decode = { status: 'drift', at: '2026-12-04T00:00:00Z', evidence: ['session_id moved under a new key'] };
  await appendObservation(storePath('codex', env), 'codex', { attempt: 'attempt-1', at: '2026-12-04T00:00:00Z', block: drift });
  const refused = await install(args, at('0.168.0'));
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^relay: UNQUALIFIED_ROUTE: unqualified route \(codex,SessionStart,registry,600000\): decode drifted at 0\.168\.0 \(2026-12-04T00:00:00Z\): session_id moved under a new key\n$/);
  const elsewhere = await install(args, { env: { HOME: s.root, RELAY_STATE_DIR: join(s.root, 'other-state') }, harnessVersion: () => '0.168.0' });
  assert.equal(elsewhere.code, 0, 'the store is the one under relay\'s state directory');
  assert.match(elsewhere.err, /carried evidence/);
});

// Three sources: the committed record, the probing host's shared observations file, then this
// host's store (last, so it wins ties).
test('install --observations admits a carried Stop route on the shared file\'s exact-version pass, and refuses its drift', async (t) => {
  const s = await scratch(t), env = { HOME: s.root, RELAY_STATE_DIR: join(s.root, 'state') };
  const configDigest = createHash('sha256').update(await readFile(s.file)).digest('hex'), record = join(s.root, 'record.json');
  const routes = registryRoutes(bindingsFor('codex').filter((b) => b.event === 'Stop'));
  await writeFile(record, JSON.stringify(qualificationFor({ harness: 'codex', version: '0.167.2', configDigest, routes })));
  const node = await fakeNode(join(s.root, 'stable')), shared = join(s.root, 'codex.observations.json');
  const args = ['--pretty', 'install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--node', node, '--event', 'Stop', '--qualification', record, '--session-mode', 'interactive'];
  const run = (extra) => install([...args, ...extra], { env, harnessVersion: () => '0.168.0' });
  const writeShared = (...blocks) => writeFile(shared, JSON.stringify({ schema: 1, harness: 'codex', observations: blocks.map((block, i) => ({ attempt: `attempt-${i + 1}`, at: '2026-12-04T00:00:00Z', block })) }));

  const carried = await run([]);
  assert.equal(carried.code, 1, 'without the shared file a fail-closed Stop waits for retryFlag observed at this version');
  assert.match(carried.err, /needs retryFlag passed, observed at 0\.168\.0 interactive/);
  assert.equal((await run(['--observations', shared])).code, 1, 'an absent shared file adds nothing');

  const pass = contractBlock({ harness: 'codex', version: '0.168.0', routes, at: '2026-12-04T00:00:00Z' });
  await writeShared(pass);
  const admitted = await run(['--observations', shared]);
  assert.deepEqual([admitted.code, admitted.err], [0, ''], admitted.err);

  const rerun = structuredClone(pass); rerun.routes[0].retryFlag = { status: 'unknown', at: '2026-12-05T00:00:00Z', evidence: ['the rerun could not start the harness'] };
  await appendObservation(storePath('codex', env), 'codex', { attempt: 'attempt-9', at: '2026-12-05T00:00:00Z', block: rerun });
  assert.equal((await run(['--observations', shared])).code, 0, 'an unknown in this host\'s store does not replace the shared pass');

  const drift = structuredClone(pass); drift.routes[0].decode = { status: 'drift', at: '2026-12-04T01:00:00Z', evidence: ['session_id moved under a new key'] };
  await writeShared(pass, drift);
  const refused = await run(['--observations', shared]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /decode drifted at 0\.168\.0 \(2026-12-04T01:00:00Z\): session_id moved under a new key/);

  await writeFile(shared, JSON.stringify({ schema: 1, harness: 'claude-code', observations: [] }));
  assert.match((await run(['--observations', shared])).err, /INVALID_STORE: invalid shared observations file .*not codex/);
  const alone = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, '--observations', shared], { env });
  assert.equal(alone.code, 2);
  assert.match(alone.err, /--observations requires --qualification/);
});

test('install --apply records its cutover with the frozen recovery command in the contract store', async (t) => {
  const s = await scratch(t), env = { HOME: s.root, RELAY_STATE_DIR: join(s.root, 'state') };
  const prior = planHooks({ text: '{"hooks":{}}', harness: 'codex', relayBin: '/prior/relay/bin/relay.js', nodeBin: '/prior/node', subscribersPath: '/prior/config/subscribers.json' });
  await writeFile(s.target, prior);
  const artifact = join(s.root, 'cutover.json');
  const applied = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, ...await s.q('codex'), '--event', 'SessionStart', '--apply', '--artifact', artifact], { env });
  assert.equal(applied.code, 0, applied.err);
  const { cutovers } = await readStore(storePath('codex', env), 'codex');
  assert.equal(cutovers.length, 1);
  assert.deepEqual({ ...cutovers[0], at: 'checked' }, { target: s.target, artifact, recoveryCommand: `'/prior/node' '/prior/relay/bin/relay.js' rollback --artifact '${artifact}'`, at: 'checked' });
  assert.ok(Date.now() - Date.parse(cutovers[0].at) < 60000);
  const plain = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, ...await s.q('codex'), '--event', 'SessionStart'], { env });
  assert.equal(plain.code, 0, plain.err);
  assert.equal((await readStore(storePath('codex', env), 'codex')).cutovers.length, 1, 'a plan without --apply records nothing');
});

test('install --apply whose cutover record cannot be written names the artifact and its rollback command', async (t) => {
  // Break caught (review M3): the settings are already written, so the error must hand the operator what the
  // store could not keep: the retained artifact and the frozen command that undoes the cutover.
  const s = await scratch(t), state = join(s.root, 'state'), env = { HOME: s.root, RELAY_STATE_DIR: state };
  const prior = planHooks({ text: '{"hooks":{}}', harness: 'codex', relayBin: '/prior/relay/bin/relay.js', nodeBin: '/prior/node', subscribersPath: '/prior/config/subscribers.json' });
  await writeFile(s.target, prior);
  // A state directory this user cannot write: the store reads as empty, and its first write fails.
  await mkdir(state, { mode: 0o500 });
  const artifact = join(s.root, 'cutover.json');
  const applied = await install(['install', '--harness', 'codex', '--subscribers', s.file, '--target', s.target, ...await s.q('codex'), '--event', 'SessionStart', '--apply', '--artifact', artifact], { env });
  await chmod(state, 0o700);
  assert.equal(applied.code, 1);
  assert.notEqual(await readFile(s.target, 'utf8'), prior, 'the apply itself went through');
  const { detail } = JSON.parse(applied.err).error;
  assert.match(detail, /^CUTOVER_UNRECORDED: /);
  assert.ok(detail.includes(`the cutover was applied (artifact ${artifact})`), detail);
  assert.ok(detail.includes(`'/prior/node' '/prior/relay/bin/relay.js' rollback --artifact '${artifact}' (target ${s.target})`), detail);
  assert.match(detail, /Keep the artifact: no other record of this cutover exists/);
  assert.match(detail, /IO_ERROR: cannot create state directory/, 'and the store\'s own failure');
});
