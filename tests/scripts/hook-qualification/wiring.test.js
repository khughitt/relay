import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const wiring = join(root, 'scripts/hook-qualification/wiring.mjs');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const childEnv = (home) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home });

/** Git with an environment built key by key and no host config. */
const gitIn = (dir) => {
  const env = { ...childEnv(dir), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  return (cwd, ...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
};
/** A new repository whose writes stay inside it. */
function repository(git, repo) {
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--quiet');
  assert.equal(git(repo, 'rev-parse', '--show-toplevel'), repo);
  assert.equal(git(repo, 'rev-parse', '--absolute-git-dir'), join(repo, '.git'));
  assert.equal(git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'index'), join(repo, '.git', 'index'));
}
/** Commit one file, returning the identity a manifest records for it. */
function committed(git, repo, path) {
  git(repo, 'add', path);
  git(repo, 'commit', '--quiet', '-m', 'settings');
  const commit = git(repo, 'rev-parse', 'HEAD');
  return { repository: 'hq-local', commit, path, blob: git(repo, 'rev-parse', `${commit}:${path}`) };
}

const relayLine = (entry, config, route, outerMs = 600000, harness = 'claude-code') =>
  `'${process.execPath}' '${entry}' hook --harness ${harness} --outer-ms ${outerMs} --subscribers '${config}' ${route}`;
const stopHooks = (entry, config) => ({ Stop: [{ hooks: [
  { type: 'command', command: '/usr/bin/true' },
  { type: 'command', timeout: 600, command: relayLine(entry, config, 'Stop') },
] }] });

function fixture(t, host = hostname(), { event = 'Stop', hooks = stopHooks, harness = 'claude-code', path = 'harnesses/claude/settings.json' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-wiring-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = childEnv(dir);
  const run = (command, args) => spawnSync(command, args, { env, encoding: 'utf8' });
  const git = gitIn(dir), repo = join(dir, 'hq-local'), live = join(repo, path);
  repository(git, repo);
  mkdirSync(dirname(live), { recursive: true });
  const installed = join(dir, 'installed relay');
  const config = join(dir, 'installed subscribers.json');
  mkdirSync(join(installed, 'bin'), { recursive: true });
  mkdirSync(join(installed, 'src'), { recursive: true });
  writeFileSync(join(installed, 'bin', 'relay.js'), '// relay entry\n');
  writeFileSync(join(installed, 'src', 'index.js'), '// relay module\n');
  writeFileSync(join(installed, 'package.json'), '{"name":"relay","version":"0.5.0"}\n');
  const configBytes = '{"schema":2,"subscribers":[]}\n';
  writeFileSync(config, configBytes);
  const entry = join(installed, 'bin', 'relay.js');
  const settingsValue = { hooks: hooks(entry, config), model: 'claude-haiku-5-5', modelSettings: { 'claude-haiku-5-5': { effortLevel: 'high' } } };
  const snapshot = join(dir, 'settings-snapshot.json');
  writeFileSync(snapshot, json(settingsValue));
  // The committed file differs from the snapshot outside its hooks table: another model and effort level.
  writeFileSync(live, json({ ...settingsValue, model: 'claude-a-much-longer-model-name', modelSettings: { 'claude-a-much-longer-model-name': { effortLevel: 'low' } } }));
  const settings = committed(git, repo, path);
  const files = ['bin/relay.js', 'package.json', 'src/index.js'];
  const listing = files.map((file) => `${sha(readFileSync(join(installed, file)))}  ${file}\n`).join('');
  const manifestFile = join(dir, 'stop-manifest.json');
  const manifest = { host, harness, event, version: '2.1.331', mode: 'interactive',
    settings: { ...settings, liveSha256: sha(readFileSync(snapshot)) },
    deployed: { packageSha256: sha(listing), configSha256: sha(configBytes), outerMs: 600000 } };
  writeFileSync(manifestFile, JSON.stringify({ schema: 1, host, manifests: [manifest] }));
  const invoke = (file) => run(process.execPath, [wiring, '--settings-root', repo, '--snapshot', snapshot, file]);
  const check = () => invoke(manifestFile);
  const record = (change) => { const set = readJson(manifestFile); change(set.manifests[0]); writeFileSync(manifestFile, JSON.stringify(set)); };
  return { check, invoke, record, git, repo, path, settings, config, live, manifestFile, dir, run, snapshot };
}

test('wiring compares hook tables, not whole settings files, and verifies every frozen deployment identity', (t) => {
  // Break caught: a changed non-hook setting such as a model's effort level must never invalidate evidence.
  const f = fixture(t);
  const result = f.check();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /recorded hooks table = snapshot hooks table: PASS/);
  assert.match(result.stdout, /relay line outer budget: PASS/);
  assert.match(result.stdout, new RegExp(`settings read at hq-local commit ${f.settings.commit} blob ${f.settings.blob}`));
  assert.doesNotMatch(result.stdout, /git diff|hq HEAD|settings blob:/);
  assert.match(result.stdout, /ALL PASS/);
});

test('wiring compares against the recorded commit after the live file has changed', (t) => {
  // Break caught: a baseline measured after the cutover replaced it would never match the live settings.
  const f = fixture(t), live = readJson(f.live);
  live.hooks.Stop[0].hooks.length = 1;
  writeFileSync(f.live, json(live));
  assert.equal(f.check().status, 0, 'an uncommitted change');
  committed(f.git, f.repo, f.path);
  assert.equal(f.check().status, 0, 'a later commit');
  rmSync(f.live);
  const result = f.check();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ALL PASS/);
});

test('wiring refuses a recorded blob that is not the commit\'s blob', (t) => {
  // Break caught: a manifest naming one commit and another version of the file would describe a composition that never ran.
  const f = fixture(t), first = f.settings;
  const live = readJson(f.live);
  live.model = 'another';
  writeFileSync(f.live, json(live));
  const second = committed(f.git, f.repo, f.path);
  f.record((manifest) => { manifest.settings.blob = second.blob; });
  const result = f.check();
  assert.equal(result.status, 2);
  assert.match(result.stderr, new RegExp(`harnesses/claude/settings\\.json is blob ${first.blob} at commit ${first.commit}, not the recorded ${second.blob}`));
  assert.doesNotMatch(result.stdout, /PASS/);
});

test('wiring refuses a settings identity it cannot read from the settings root', (t) => {
  const f = fixture(t);
  for (const [change, message] of [
    [{ commit: 'c'.repeat(40) }, /the settings root has no commit c{40}/],
    [{ commit: 'HEAD' }, /full commit/],
    [{ commit: '--output=x' }, /full commit/],
    [{ path: 'harnesses/claude/absent.json' }, /must name a committed regular file/],
    [{ path: '../settings.json' }, /relative to the settings root/],
    [{ repository: 'hq' }, /needs hq-local settings/],
  ]) {
    f.record((manifest) => { manifest.settings = { ...manifest.settings, ...f.settings, ...change }; });
    const result = f.check();
    assert.equal(result.status, 2, JSON.stringify(change));
    assert.match(result.stderr, message);
  }
  const noRoot = f.run(process.execPath, [wiring, '--snapshot', f.snapshot, f.manifestFile]);
  assert.equal(noRoot.status, 2);
  assert.match(noRoot.stderr, /usage: node wiring\.mjs --settings-root REPO/);
  const old = f.run(process.execPath, [wiring, '--hq', f.repo, '--settings-root', f.repo, '--snapshot', f.snapshot, f.manifestFile]);
  assert.equal(old.status, 2);
  assert.match(old.stderr, /--hq/);
});

test('wiring reads a Codex hooks file from the settings root by its own matcher fields', (t) => {
  const codex = (entry, config) => ({ SessionStart: [{ hooks: [{ type: 'command', timeout: 600, command: relayLine(entry, config, 'SessionStart', 600000, 'codex') }] }] });
  const f = fixture(t, hostname(), { harness: 'codex', event: 'SessionStart', hooks: codex, path: 'harnesses/codex/hooks.json' });
  const result = f.check();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /binding SessionStart matcher null timeout 600/);
  f.record((manifest) => { manifest.harness = 'pi'; });
  assert.match(f.check().stderr, /pi: unsupported hook settings harness/);
});

test('wiring fails when a recorded hook timeout differs from the frozen snapshot', (t) => {
  // Break caught: comparing only the relay binding's command misses a changed hook timeout.
  const f = fixture(t);
  const live = readJson(f.live);
  live.hooks.Stop[0].hooks[1].timeout = 900;
  writeFileSync(f.live, json(live));
  const changed = committed(f.git, f.repo, f.path);
  f.record((manifest) => { Object.assign(manifest.settings, changed); });
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /recorded hooks table = snapshot hooks table: FAIL/);
  assert.match(result.stdout, /SOME FAIL/);
});

test('wiring refuses a foreign host label and an empty manifest set', (t) => {
  // Break caught: two passing reports produced on one host must not be attributable to two measurement hosts.
  const f = fixture(t, 'a-different-host');
  const mismatch = f.check();
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stdout, /executing hostname: FAIL/);
  const empty = join(f.dir, 'empty.json');
  writeFileSync(empty, '{"schema":1,"host":"a-different-host","manifests":[]}');
  const emptyResult = f.invoke(empty);
  assert.notEqual(emptyResult.status, 0);
  assert.doesNotMatch(emptyResult.stdout, /ALL PASS/);
});

test('wiring requires the manifest set wrapper to name its host explicitly', (t) => {
  // Break caught: falling back from a missing set host to the route host loses the set identity condition.
  const f = fixture(t);
  const set = readJson(f.manifestFile);
  delete set.host;
  writeFileSync(f.manifestFile, JSON.stringify(set));
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /manifest set hostname: FAIL/);
});

test('wiring fails closed when the installed subscriber composition changed', (t) => {
  // Break caught: reporting only settings identity can miss a changed deployed subscriber config.
  const f = fixture(t);
  writeFileSync(f.config, '{"schema":2,"subscribers":[{"name":"changed"}]}\n');
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /deployed subscriber config sha256: FAIL/);
  assert.match(result.stdout, /SOME FAIL/);
  const before = readFileSync(f.manifestFile);
  assert.deepEqual(readFileSync(f.manifestFile), before, 'a failed check does not rewrite its manifest');
});

// The deployed shape of the six other routes: Notification's two routes share one native event under
// distinct matchers, and PreToolUse's wildcard relay hook sits beside a separate AskUserQuestion ask hook.
const sixRouteHooks = (entry, config) => ({
  PreToolUse: [
    { matcher: '*', hooks: [{ type: 'command', timeout: 600, command: relayLine(entry, config, 'PreToolUse') }] },
    { matcher: '*', hooks: [{ type: 'command', timeout: 5, command: '~/hq/tools/turn-pause --harness claude-code PreToolUse' }] },
    { matcher: 'AskUserQuestion', hooks: [{ type: 'command', timeout: 86400, command: `'${process.execPath}' '/opt/relay/v0.7.0/bin/relay.js' ask --harness claude-code --handback PreToolUse` }] },
  ],
  Notification: [
    { matcher: 'idle_prompt', hooks: [{ type: 'command', timeout: 600, command: relayLine(entry, config, 'Notification:idle_prompt') }] },
    { matcher: 'permission_prompt', hooks: [{ type: 'command', timeout: 600, command: relayLine(entry, config, 'Notification:permission_prompt') }] },
  ],
});

test('wiring binds each Notification route by its native event and matcher', (t) => {
  // Break caught: indexing the hooks table by the route key finds zero commands for Notification:idle_prompt.
  for (const event of ['Notification:idle_prompt', 'Notification:permission_prompt', 'PreToolUse']) {
    const f = fixture(t, hostname(), { event, hooks: sixRouteHooks });
    const result = f.check();
    assert.equal(result.status, 0, `${event}: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, /ALL PASS/);
    assert.match(result.stdout, event === 'PreToolUse' ? /binding PreToolUse matcher "\*" timeout 600/ : new RegExp(`binding Notification matcher "${event.split(':')[1]}"`));
  }
});

test('wiring refuses a Notification relay command filed under the other matcher', (t) => {
  // Break caught: a route bound under the wrong matcher would be timed but never selected for its case.
  const swapped = (entry, config) => ({ Notification: [
    { matcher: 'permission_prompt', hooks: [{ type: 'command', timeout: 600, command: relayLine(entry, config, 'Notification:idle_prompt') }] },
  ] });
  const f = fixture(t, hostname(), { event: 'Notification:idle_prompt', hooks: swapped });
  const result = f.check();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /group matcher "permission_prompt" does not select idle_prompt/);
});

// agy: hq's agy hooks file lives in hq's `local`, its own Git repository inside the hq checkout, and is read
// through its one group's event tables.
function agyFixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-wiring-agy-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...childEnv(dir), GEMINI_API_KEY: 'fake-gemini-key' };
  const git = gitIn(dir), hq = join(dir, 'hq'), local = join(hq, 'local');
  for (const repo of [hq, local]) repository(git, repo);
  const installed = join(dir, 'installed relay'), config = join(dir, 'installed subscribers.json');
  mkdirSync(join(installed, 'bin'), { recursive: true });
  mkdirSync(join(installed, 'src'), { recursive: true });
  writeFileSync(join(installed, 'bin', 'relay.js'), '// relay entry\n');
  writeFileSync(join(installed, 'src', 'index.js'), '// relay module\n');
  writeFileSync(join(installed, 'package.json'), '{"name":"relay","version":"0.5.0"}\n');
  const configBytes = '{"schema":2,"subscribers":[]}\n';
  writeFileSync(config, configBytes);
  const entry = join(installed, 'bin', 'relay.js');
  const line = (event) => `'${process.execPath}' '${entry}' hook --harness agy --outer-ms 60000 --subscribers '${config}' ${event}`;
  const hooks = { hq: { enabled: true,
    SessionStart: [{ type: 'command', command: line('SessionStart'), timeout: 60 }],
    Stop: [{ type: 'command', command: "/home/u/.local/bin/agy-hook Stop --guard 'tasks hook claim-guard'" }, { type: 'command', command: line('Stop'), timeout: 60 }] } };
  const path = 'harnesses/agy/hooks.json', live = join(local, path), snapshot = join(dir, 'agy-snapshot.json');
  mkdirSync(dirname(live), { recursive: true });
  writeFileSync(live, json(hooks));
  writeFileSync(snapshot, json(hooks));
  const settings = committed(git, local, path);
  const listing = ['bin/relay.js', 'package.json', 'src/index.js'].map((file) => `${sha(readFileSync(join(installed, file)))}  ${file}\n`).join('');
  const manifestFile = join(dir, 'agy-manifest.json');
  const manifest = { host: hostname(), harness: 'agy', event: 'Stop', version: '1.6.1', mode: 'interactive',
    settings: { ...settings, liveSha256: sha(readFileSync(snapshot)) },
    deployed: { packageSha256: sha(listing), configSha256: sha(configBytes), outerMs: 60000 } };
  writeFileSync(manifestFile, JSON.stringify({ schema: 1, host: hostname(), manifests: [manifest] }));
  const check = (options = ['--settings-root', local]) => spawnSync(process.execPath, [wiring, ...options, '--snapshot', snapshot, manifestFile], { env, encoding: 'utf8' });
  const record = (change) => { const set = readJson(manifestFile); Object.assign(set.manifests[0].settings, change); writeFileSync(manifestFile, JSON.stringify(set)); };
  return { check, record, hooks, live, hq, local, path, git, settings };
}

test('agy wiring reads the relay line from the settings root and compares the group event tables', (t) => {
  const f = agyFixture(t);
  const result = f.check();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, new RegExp(`binding Stop matcher null timeout 60; settings read at hq-local commit ${f.settings.commit} blob ${f.settings.blob}`));
  assert.match(result.stdout, /recorded hooks table = snapshot hooks table: PASS/);
  assert.match(result.stdout, /relay line outer budget: PASS/);
  assert.match(result.stdout, /ALL PASS/);
});

test('agy wiring fails when the recorded agy table differs from the snapshot', (t) => {
  const f = agyFixture(t);
  const hooks = structuredClone(f.hooks);
  hooks.hq.Stop[1].timeout = 61;
  writeFileSync(f.live, json(hooks));
  assert.equal(f.check().status, 0, 'an uncommitted change is not the baseline');
  f.record(committed(f.git, f.local, f.path));
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /recorded hooks table = snapshot hooks table: FAIL/);
});

test('agy wiring refuses a settings root that is not its own repository', (t) => {
  // Break caught: a path resolved in the outer hq repository is not the file hq's local pins.
  const f = agyFixture(t);
  const plain = join(f.hq, 'plain');
  mkdirSync(join(plain, 'harnesses', 'agy'), { recursive: true });
  writeFileSync(join(plain, f.path), json(f.hooks));
  f.git(f.hq, 'add', 'plain');
  f.git(f.hq, 'commit', '--quiet', '-m', 'outer copy');
  const outer = f.check(['--settings-root', plain]);
  assert.equal(outer.status, 2);
  assert.match(outer.stderr, /--settings-root must name the root of the Git repository that tracks the settings file/);
});
