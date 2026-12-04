import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { applyArtifact, rollbackArtifact, validateArtifact, writeAtomicSync } from '../../src/install/atomic.js';

const change = (path, before, after) => ({ path, before, after });
const artifact = (changes) => ({ schema: 1, harness: 'codex', changes, evidence: null });
const setup = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, target: join(dir, 'hooks.json'), artifact: join(dir, 'artifact.json') };
};

test('artifact validation rejects non-deterministic and invalid changes', () => {
  assert.deepEqual(validateArtifact(artifact([])), artifact([]));
  assert.throws(() => validateArtifact(artifact([{ path: '/tmp/x', before: 'a', after: 'a' }])), { code: 'INVALID_ARTIFACT', message: /change must differ/ });
  assert.throws(() => validateArtifact(artifact([{ path: 'relative', before: null, after: 'a' }])), { code: 'INVALID_ARTIFACT', message: /absolute/ });
  assert.throws(() => validateArtifact({ ...artifact([]), unknown: true }), { code: 'INVALID_ARTIFACT', message: /unexpected field/ });
});

test('apply writes and fsyncs the artifact before the first target rename', async t => {
  const p = await setup(t);
  await writeFile(p.target, 'before');
  const calls = [];
  const io = {
    ...fs,
    fsyncSync(fd) { calls.push(['fsync', fd]); return fs.fsyncSync(fd); },
    renameSync(from, to) { calls.push(['rename', from, to]); return fs.renameSync(from, to); },
  };
  applyArtifact(p.artifact, artifact([change(p.target, 'before', 'after')]), { io });
  assert.equal(await readFile(p.target, 'utf8'), 'after');
  assert.equal(JSON.parse(await readFile(p.artifact, 'utf8')).changes[0].after, 'after');
  assert.deepEqual(calls.map(([kind]) => kind), ['fsync', 'rename', 'fsync', 'rename']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'rename').map(([, , to]) => to), [p.artifact, p.target]);
});

test('apply refuses preimage drift and a present before-null target', async t => {
  const p = await setup(t);
  await writeFile(p.target, 'third-party');
  assert.throws(() => applyArtifact(p.artifact, artifact([change(p.target, 'before', 'after')])),
    { code: 'TARGET_DRIFT', message: `target drift: ${p.target} matches neither image; apply expected its before image` });
  assert.throws(() => applyArtifact(p.artifact, artifact([change(p.target, null, 'after')])),
    { code: 'TARGET_DRIFT', message: `target drift: ${p.target} matches neither image; apply expected it absent` });
  assert.equal(await readFile(p.target, 'utf8'), 'third-party');
});

test('apply preflights later targets before saving the artifact or changing earlier targets', async t => {
  const p = await setup(t), second = join(p.dir, 'second.json');
  await writeFile(p.target, 'before');
  await writeFile(second, 'drift');
  const value = artifact([change(p.target, 'before', 'after'), change(second, 'before', 'after')]);
  assert.throws(() => applyArtifact(p.artifact, value), { code: 'TARGET_DRIFT' });
  assert.equal(fs.existsSync(p.artifact), false);
  assert.equal(await readFile(p.target, 'utf8'), 'before');

  await writeFile(p.artifact, 'existing recovery artifact');
  fs.unlinkSync(second);
  fs.symlinkSync(p.target, second);
  assert.throws(() => applyArtifact(p.artifact, value), { code: 'UNSAFE_TARGET' });
  assert.equal(await readFile(p.artifact, 'utf8'), 'existing recovery artifact');
  assert.equal(await readFile(p.target, 'utf8'), 'before');
});

test('apply rechecks a target that changes after preflight', async t => {
  const p = await setup(t);
  await writeFile(p.target, 'before');
  const io = {
    ...fs,
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (to === p.artifact) fs.writeFileSync(p.target, 'drift after preflight');
    },
  };
  assert.throws(() => applyArtifact(p.artifact, artifact([change(p.target, 'before', 'after')]), { io }),
    { code: 'TARGET_DRIFT' });
  assert.equal(await readFile(p.target, 'utf8'), 'drift after preflight');
  assert.equal(fs.existsSync(p.artifact), true);
});

test('apply and rollback name an absent target that the operation expected to hold an image', async t => {
  const p = await setup(t);
  assert.throws(() => applyArtifact(p.artifact, artifact([change(p.target, 'before', 'after')])),
    { code: 'TARGET_DRIFT', message: `target drift: ${p.target} is absent; apply expected its before image` });
  assert.throws(() => rollbackArtifact(artifact([change(p.target, 'before', 'after')])),
    { code: 'TARGET_DRIFT', message: `target drift: ${p.target} is absent; rollback expected its after image` });
  assert.equal(fs.existsSync(p.target), false);
});

test('rollback refuses a before-null target that holds other bytes', async t => {
  const p = await setup(t);
  await writeFile(p.target, 'third-party');
  assert.throws(() => rollbackArtifact(artifact([change(p.target, null, 'after')])),
    { code: 'TARGET_DRIFT', message: `target drift: ${p.target} matches neither image; rollback expected its after image` });
  assert.equal(await readFile(p.target, 'utf8'), 'third-party');
});

test('atomic writer cleans its sibling temporary file after a rename failure', async t => {
  const p = await setup(t), temp = `${p.target}.tmp.fixed`;
  const io = { ...fs, renameSync() { throw new Error('rename blocked'); } };
  assert.throws(() => writeAtomicSync(p.target, 'after', { io, suffix: () => 'fixed' }), /rename blocked/);
  assert.equal(fs.existsSync(temp), false);
});

test('rollback restores after, skips before, and refuses drift per file', async t => {
  const p = await setup(t), second = join(p.dir, 'second.json'), third = join(p.dir, 'third.json');
  await writeFile(p.target, 'after');
  await writeFile(second, 'before');
  await writeFile(third, 'drift');
  const a = artifact([change(p.target, 'before', 'after'), change(second, 'before', 'after'), change(third, 'before', 'after')]);
  assert.throws(() => rollbackArtifact(a), { code: 'TARGET_DRIFT', message: `target drift: ${third} matches neither image; rollback expected its after image` });
  assert.equal(await readFile(p.target, 'utf8'), 'before');
  assert.equal(await readFile(second, 'utf8'), 'before');
  assert.equal(await readFile(third, 'utf8'), 'drift');
});

test('rollback removes only a matching before-null target', async t => {
  const p = await setup(t);
  await writeFile(p.target, 'after');
  rollbackArtifact(artifact([change(p.target, null, 'after')]));
  assert.equal(fs.existsSync(p.target), false);
});

test('apply and rollback refuse a symlink or non-file target as unsafe', async t => {
  const p = await setup(t), real = join(p.dir, 'real.json');
  await writeFile(real, 'before'); fs.symlinkSync(real, p.target);
  for (const run of [() => applyArtifact(p.artifact, artifact([change(p.target, 'before', 'after')])),
    () => rollbackArtifact(artifact([change(p.target, 'before', 'after')]))]) {
    assert.throws(run, { code: 'UNSAFE_TARGET', message: `unsafe target: ${p.target} is a symlink or not a regular file` });
  }
  const dir = join(p.dir, 'dir.json'); fs.mkdirSync(dir);
  assert.throws(() => rollbackArtifact(artifact([change(dir, 'before', 'after')])), { code: 'UNSAFE_TARGET' });
  assert.equal(await readFile(real, 'utf8'), 'before');
});
