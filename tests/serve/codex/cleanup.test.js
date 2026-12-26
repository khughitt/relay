import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup } from '../../fixtures/cleanup.js';
import { peer } from '../../fixtures/codex-wire.js';

/** A stand-in test context: end() runs its hooks as Node does, in order, stopping at a throw. */
function context() {
  const hooks = [];
  return { after: (hook) => { hooks.push(hook); }, async end() { for (const hook of hooks) await hook(); } };
}

test('cleanup runs last registered first and finishes after a failure', async () => {
  const t = context(), ran = [], failure = Error('removal');
  cleanup(t, () => ran.push('directory'));
  cleanup(t, () => { ran.push('socket'); throw failure; });
  cleanup(t, async () => { await null; ran.push('connector'); });
  await assert.rejects(t.end(), (error) => error === failure);
  assert.deepEqual(ran, ['connector', 'socket', 'directory']);
});

test('cleanup reports every failure', async () => {
  const t = context(), first = Error('first'), second = Error('second');
  cleanup(t, () => { throw first; });
  cleanup(t, async () => { throw second; });
  await assert.rejects(t.end(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [second, first]);
    return true;
  });
});

test('a release that is not a function is reported and skips nothing', async () => {
  const t = context(), ran = [];
  cleanup(t, () => ran.push('directory'));
  cleanup(t, undefined);
  await assert.rejects(t.end(), TypeError);
  assert.deepEqual(ran, ['directory']);
});

test('what a timed-out test opens is released at once, even when it registered nothing before', () => {
  const ran = [];
  // Node never runs a hook added after the test has ended.
  const t = { signal: AbortSignal.abort(), after() {} };
  cleanup(t, () => ran.push('directory'));
  cleanup(t, () => ran.push('socket'));
  assert.deepEqual(ran, ['directory', 'socket']);
});

test('a peer that cannot listen leaves no directory behind', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'relay-listen-'));
  const inherited = process.env.TMPDIR;
  t.after(() => {
    if (inherited === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = inherited;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.TMPDIR = root;
  t.mock.method(net.Server.prototype, 'listen', function refuse() {
    process.nextTick(() => this.emit('error', Object.assign(Error('refused'), { code: 'EACCES' })));
    return this;
  });
  const inner = context();
  await assert.rejects(peer(inner), { code: 'EACCES' });
  await inner.end();
  assert.deepEqual(readdirSync(root), []);
});

for (const [name, reason] of [['unremovable', /EACCES|EPERM/], ['late', /timed out/]]) {
  test(`a codex test whose teardown is ${name} still lets its process exit`, { skip: process.getuid?.() === 0 && 'root ignores directory modes' }, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'rcl-'));
    t.after(() => {
      for (const entry of readdirSync(root)) if (readdirSync(join(root, entry)).includes('locked')) chmodSync(join(root, entry, 'locked'), 0o700);
      rmSync(root, { recursive: true, force: true });
    });
    const child = spawnSync(process.execPath, [new URL('../../fixtures/codex-cleanup-worker.mjs', import.meta.url).pathname], {
      env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, CLEANUP_CASE: name }, encoding: 'utf8', timeout: 20000,
    });
    assert.equal(child.signal, null, `the process was still alive after 20 s\n${child.stdout}`);
    assert.equal(child.status, 1);
    assert.match(child.stdout, reason);
    assert.deepEqual(readdirSync(root).filter((entry) => entry.startsWith('rq-wire-')), []);
  });
}
