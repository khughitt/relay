import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, symlink } from 'node:fs/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSnapshot } from '../src/bus/transaction.js';
import { TEST_SEARCH_PATH, tempPaths, writeSubscribers } from './fixtures/relay-state.js';
import { argv, guard, strip, payload, hook, absent } from './fixtures/dispatch.js';

// Executable resolution: argv[0] is a basename found in the configured search path alone. Each
// tree holds a checkout, a linked worktree, a non-Git directory and the host's listed directory.
const sh = (...lines) => ['#!/bin/sh', 'cat >/dev/null', ...lines, ''].join('\n');
const ALLOW = `printf '{"decision":"allow"}'`, DENY = `printf '{"decision":"deny","reason":"the fake guard ran"}'`;
async function script(path, text) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, text, { mode: 0o755 }); }
const guardNamed = (command, over = {}) => ({ name: 'resolved', role: 'guard', kinds: ['before-tool'], harnesses: ['claude-code'], argv: [command], timeoutMs: 2000, ...over });
async function host(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-resolve-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), worktree = join(root, 'worktree'), plain = join(root, 'plain'), hostbin = join(root, 'hostbin'), other = join(root, 'other');
  for (const dir of [join(repo, '.git', 'worktrees', 'w'), worktree, plain, hostbin, other]) await mkdir(dir, { recursive: true });
  await writeFile(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'w')}\n`);
  return { root, repo, worktree, plain, hostbin, other, list: [hostbin, ...TEST_SEARCH_PATH] };
}

test('a fake guard on the hook PATH is never selected', async (t) => {
  for (const [where, cwdOf, binOf] of [['the event repository', (f) => f.repo, (f) => join(f.repo, 'bin')], ['a non-Git working directory', (f) => f.plain, (f) => join(f.plain, 'bin')], ['neither', (f) => f.plain, (f) => join(f.other, 'bin')]]) {
    const p = await tempPaths(t), f = await host(t), fake = binOf(f);
    await script(join(f.hostbin, 'relay-test-guard'), sh(`: > ${join(f.root, 'configured')}`, ALLOW));
    await script(join(fake, 'relay-test-guard'), sh(`: > ${join(f.root, 'fake')}`, DENY));
    await writeSubscribers(p, [guardNamed('relay-test-guard')], { searchPath: f.list });
    const r = await hook(p, { body: payload({ cwd: cwdOf(f) }), deps: { env: { PATH: `${fake}:/usr/bin:/bin`, HOME: f.root } } });
    assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }, where);
    assert.equal(await absent(join(f.root, 'configured')), false, where);
    assert.ok(await absent(join(f.root, 'fake')), where);
  }
});

test('the same configuration selects the same command from anywhere', async (t) => {
  const f = await host(t), hostile = join(f.other, 'bin');
  await script(join(f.hostbin, 'relay-test-guard'), sh(`printf '%s' "$0" > ${join(f.root, 'ran')}`, ALLOW));
  await script(join(hostile, 'relay-test-guard'), sh(DENY));
  for (const cwd of [f.repo, f.worktree, f.plain, '/']) for (const PATH of [`${hostile}:/usr/bin:/bin`, undefined]) {
    const p = await tempPaths(t);
    rmSync(join(f.root, 'ran'), { force: true });
    await writeSubscribers(p, [guardNamed('relay-test-guard')], { searchPath: f.list });
    const r = await hook(p, { body: payload({ cwd }), deps: { env: { HOME: f.root, ...(PATH === undefined ? {} : { PATH }) } } });
    assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }, `${cwd} ${PATH}`);
    assert.equal(await readFile(join(f.root, 'ran'), 'utf8'), join(f.hostbin, 'relay-test-guard'), `${cwd} ${PATH}`);
  }
});

test('subscriber argv stays literal and runs in the event cwd; it and its helpers see only the list', async (t) => {
  const f = await host(t), decoys = join(f.repo, 'bin'), tools = join(f.root, 'tools');
  const list = [f.hostbin, tools, ...TEST_SEARCH_PATH], env = { PATH: `${decoys}:/usr/bin:/bin`, HOME: f.root };
  const run = async (subscriber) => { const p = await tempPaths(t); await writeSubscribers(p, [subscriber], { searchPath: list }); return hook(p, { body: payload({ cwd: f.repo }), deps: { env } }); };
  const file = join(f.root, 'argv.json');
  let r = await run(strip(guard('lit', 'argv', { argv: argv('argv', file, 'literal; $(never-run)', '*.md') })));
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { argv: ['literal; $(never-run)', '*.md'], cwd: f.repo, path: list.join(':') });
  for (const name of ['relay-interp', 'relay-helper']) {
    await script(join(tools, name), `#!/bin/sh\nprintf listed > ${join(f.root, name)}\n${name === 'relay-interp' ? `cat >/dev/null\n${ALLOW}\n` : ''}`);
    await script(join(decoys, name), `#!/bin/sh\nprintf decoy > ${join(f.root, name)}\n${name === 'relay-interp' ? `cat >/dev/null\n${ALLOW}\n` : ''}`);
  }
  await script(join(f.hostbin, 'relay-env-guard'), '#!/usr/bin/env relay-interp\n');
  await script(join(f.hostbin, 'relay-helper-guard'), sh('relay-helper', ALLOW));
  for (const [command, name] of [['relay-env-guard', 'relay-interp'], ['relay-helper-guard', 'relay-helper']]) {
    r = await run(guardNamed(command));
    assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }, command);
    assert.equal(await readFile(join(f.root, name), 'utf8'), 'listed', command);
  }
});

test('a missing env interpreter refuses and names the candidate without argv or payload', async (t) => {
  const p = await tempPaths(t), f = await host(t);
  await script(join(f.hostbin, 'relay-test-guard'), '#!/usr/bin/env relay-no-interp\n');
  await script(join(f.other, 'relay-no-interp'), sh(ALLOW));
  await writeSubscribers(p, [guardNamed('relay-test-guard', { argv: ['relay-test-guard', 'ARGV_SECRET'] })], { searchPath: f.list });
  const r = await hook(p, { body: payload({ cwd: f.repo }), deps: { env: { PATH: `${f.other}:/usr/bin:/bin`, HOME: f.root } } });
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /relay refused: GUARD_FAILED: guard resolved exited 127 \(candidate /);
  const all = r.stdout + r.stderr;
  assert.ok(all.includes(join(f.hostbin, 'relay-test-guard')), 'the candidate is named');
  assert.equal(all.includes('ARGV_SECRET'), false);
  assert.equal(all.includes('PRIVATE_COMMAND'), false);
  assert.ok(await absent(p.agentsPath));
});

test('an unusable listed candidate refuses the tool call even when a later entry holds a good one', async (t) => {
  const p = await tempPaths(t), f = await host(t);
  await writeFile(join(f.other, 'relay-test-guard'), sh(ALLOW), { mode: 0o644 });
  await script(join(f.hostbin, 'relay-test-guard'), sh(ALLOW));
  await writeSubscribers(p, [guardNamed('relay-test-guard')], { searchPath: [f.other, ...f.list] });
  const r = await hook(p, { deps: { env: { HOME: f.root } } });
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /relay refused: EXECUTABLE_UNUSABLE: guard resolved PreToolUse/);
});

test('a listed directory inside the event checkout is used there, and so is a listed link into it', async (t) => {
  const f = await host(t), bin = join(f.repo, 'bin');
  await script(join(bin, 'relay-test-guard'), sh(`printf '%s' "$0" > ${join(f.root, 'ran')}`, ALLOW));
  await symlink(join(bin, 'relay-test-guard'), join(f.hostbin, 'relay-test-guard'));
  for (const dir of [bin, f.hostbin]) {
    const p = await tempPaths(t);
    await writeSubscribers(p, [guardNamed('relay-test-guard')], { searchPath: [dir, ...TEST_SEARCH_PATH] });
    const r = await hook(p, { body: payload({ cwd: f.repo }), deps: { env: { HOME: f.root } } });
    assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }, dir);
    assert.equal(await readFile(join(f.root, 'ran'), 'utf8'), join(dir, 'relay-test-guard'));
  }
});

test('a guard whose event cwd is missing refuses through its failed spawn', async (t) => {
  const p = await tempPaths(t), f = await host(t);
  await script(join(f.hostbin, 'relay-test-guard'), sh(ALLOW));
  await writeSubscribers(p, [guardNamed('relay-test-guard')], { searchPath: f.list });
  const r = await hook(p, { body: payload({ cwd: join(f.root, 'gone') }), deps: { env: { HOME: f.root } } });
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /relay refused: GUARD_FAILED: guard resolved spawn-failed/);
});

test('an occurrence observer whose event cwd is missing is a diagnostic', async (t) => {
  const p = await tempPaths(t), f = await host(t), marker = join(f.root, 'observed');
  await script(join(f.hostbin, 'relay-test-observer'), sh(`: > ${marker}`));
  await writeSubscribers(p, [{ name: 'o', role: 'observer', registry: 'occurrence', kinds: ['before-tool'], argv: ['relay-test-observer'], timeoutMs: 1000 }], { searchPath: f.list });
  const r = await hook(p, { body: payload({ cwd: join(f.root, 'gone') }), deps: { env: { HOME: f.root } } });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stderr, /^SUBSCRIBER_FAILED: o spawn-failed/m);
  assert.ok(await absent(marker));
});

test('observer resolution failures are diagnostics; the reply and publication stand', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [{ name: 'gone', role: 'observer', registry: 'snapshot', kinds: ['before-tool'], argv: ['relay-no-such-command-x'], timeoutMs: 1000 }]);
  const r = await hook(p);
  assert.equal(r.exitCode, 0);
  assert.match(r.stderr, /^SUBSCRIBER_FAILED: gone PreToolUse EXECUTABLE_NOT_FOUND/m);
  assert.equal((await readSnapshot({ paths: p })).agents['claude-code:sess'].state, 'working');
});
