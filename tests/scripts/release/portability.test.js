import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checks, isolatedEnv } from '../../../scripts/release/portability.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/release/portability.mjs', import.meta.url));

// The portability check proves anonymous installation: no credential, config or variable of the
// host may reach its children. SSH is disabled outright, since OpenSSH finds keys through the
// passwd home directory whatever HOME says.
test('the child environment holds exactly the isolation keys', (t) => {
  process.env.RELAY_SENTINEL = '1'; t.after(() => { delete process.env.RELAY_SENTINEL; });
  const env = isolatedEnv('/t/r', '/t/r/cache');
  assert.deepEqual(Object.keys(env).sort(), ['GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT',
    'HOME', 'PATH', 'RELAY_STATE_DIR', 'TMPDIR', 'XDG_CONFIG_HOME', 'npm_config_cache', 'npm_config_globalconfig', 'npm_config_update_notifier', 'npm_config_userconfig']);
  assert.equal(env.GIT_SSH_COMMAND, '/usr/bin/false');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(env.npm_config_cache, '/t/r/cache');
  assert.equal(env.GIT_CEILING_DIRECTORIES, '/t');
  assert.equal(env.TMPDIR, '/t/r/tmp');
  assert.equal(env.npm_config_update_notifier, 'false');
  assert.equal(env.HOME, '/t/r/home');
  assert.equal(env.RELAY_SENTINEL, undefined);
});

// Global and system config are off, but git also reads the config of any repository above its
// working directory. One around the scratch directory must not redirect, or authenticate, a fetch.
test('a repository around the scratch directory cannot redirect the check', { timeout: 60000 }, (t) => {
  const outer = mkdtempSync(join(tmpdir(), 'relay-outer-')); t.after(() => rmSync(outer, { recursive: true, force: true }));
  const g = (...args) => execFileSync('git', ['-c', 'user.email=p@example.invalid', '-c', 'user.name=p', ...args], { stdio: 'ignore' });
  const remote = join(outer, 'remote.git'), src = join(outer, 'src');
  g('init', '-q', '-b', 'main', src); writeFileSync(join(src, 'f'), 'x'); g('-C', src, 'add', 'f'); g('-C', src, 'commit', '-qm', 'x');
  g('clone', '-q', '--bare', src, remote);
  g('init', '-q', outer); g('-C', outer, 'config', `url.file://${remote}.insteadOf`, 'https://example.invalid/relay.git');
  mkdirSync(join(outer, 'tmp'));
  const r = spawnSync(process.execPath, [SCRIPT, '--spec', 'git+https://example.invalid/relay.git#main', '--commit', '0'.repeat(40)],
    { env: { ...process.env, TMPDIR: join(outer, 'tmp') }, encoding: 'utf8', timeout: 50000 });
  assert.doesNotMatch(r.stdout, /^ok reach/m);
  assert.match(r.stdout, /^FAIL reach: /m);
});

// The checks below read files npm and git would have written, so crafted ones exercise every refusal offline.
const COMMIT = 'a'.repeat(40);
const SPEC = 'git+https://example.invalid/relay.git#v1.0.0';
const JSONC = 'node_modules/jsonc-parser';
function harness(t, spec = SPEC) {
  const root = mkdtempSync(join(tmpdir(), 'relay-checks-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['home', 'tmp', 'consumer']) mkdirSync(join(root, dir));
  return { root, run: Object.fromEntries(checks({ spec, commit: COMMIT, root })) };
}

test('the lockfile check names each way a resolved tree can differ from the release', (t) => {
  const { root, run } = harness(t);
  const relay = { resolved: `git+ssh://git@example.invalid/relay.git#${COMMIT}`, dependencies: { 'jsonc-parser': '^3.3.1' } };
  const dependency = { resolved: 'https://registry.npmjs.org/jsonc-parser/-/jsonc-parser-3.3.1.tgz', integrity: 'sha512-x' };
  const lockfile = (packages) => { writeFileSync(join(root, 'consumer/package-lock.json'), JSON.stringify({ packages })); return run.lockfile; };
  assert.match(lockfile({ 'node_modules/relay': relay, [JSONC]: dependency })(), /^relay .*; jsonc-parser https:.* sha512-x$/);
  assert.throws(lockfile({ 'node_modules/relay': relay }), /jsonc-parser: no lockfile entry/);
  assert.throws(lockfile({ 'node_modules/relay': relay, [JSONC]: { ...dependency, resolved: 'https://mirror.example.invalid/jsonc-parser-3.3.1.tgz' } }),
    /jsonc-parser: resolved https:\/\/mirror\.example\.invalid/);
  assert.throws(lockfile({ 'node_modules/relay': relay, [JSONC]: { resolved: dependency.resolved } }), /integrity undefined/);
  const other = `git+ssh://git@example.invalid/relay.git#${'b'.repeat(40)}`;
  assert.throws(lockfile({ 'node_modules/relay': { ...relay, resolved: other }, [JSONC]: dependency }), /relay resolved .*#b{40}, not #a{40}/);
  assert.throws(lockfile({}), /relay resolved undefined/);
});

test('the manifest check refuses a package.json npm rewrote', (t) => {
  const { root, run } = harness(t);
  const manifest = join(root, 'consumer/package.json');
  const written = (relay) => `${JSON.stringify({ private: true, type: 'module', dependencies: { relay } })}\n`;
  writeFileSync(manifest, written(SPEC));
  assert.equal(run.manifest(), `dependency kept as ${SPEC}`);
  writeFileSync(manifest, written('github:example/relay#v1.0.0'));
  assert.throws(run.manifest, /package\.json changed: .*github:example/);
});

test('the reach check needs the named ref, and for a commit only an answering repository', { timeout: 60000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-reach-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const g = (...args) => execFileSync('git', ['-c', 'user.email=p@example.invalid', '-c', 'user.name=p', ...args], { stdio: 'ignore', env });
  const repo = join(dir, 'repo');
  g('init', '-q', '-b', 'main', repo); writeFileSync(join(repo, 'f'), 'x'); g('-C', repo, 'add', 'f'); g('-C', repo, 'commit', '-qm', 'x'); g('-C', repo, 'tag', 'v1.0.0');
  const reach = (url, ref) => harness(t, `git+file://${url}#${ref}`).run.reach;
  assert.match(reach(repo, 'v1.0.0')(), /refs\/tags\/v1\.0\.0$/);
  assert.throws(reach(repo, 'v9.9.9'), /has no ref v9\.9\.9/);
  assert.match(reach(repo, COMMIT)(), /answers; a{40} is a commit$/);
  assert.throws(reach(join(dir, 'absent'), COMMIT), /Could not read from remote repository/);
});
