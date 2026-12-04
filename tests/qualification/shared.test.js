import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promoteObservations, readSharedObservations, readWriterDeclaration } from '../../src/qualification/index.js';
import { contractBlock } from '../fixtures/qualification.js';

const ROUTE = { event: 'Stop', role: 'guard', outerMs: 600000 };
const PLATFORM = 'linux';
const block = (version, at, over = {}) => {
  const value = contractBlock({ harness: 'claude-code', version, platform: PLATFORM, routes: [{ ...ROUTE, contextLimit: 10000 }], at });
  Object.assign(value.routes[0], over);
  return value;
};
const entry = (attempt, version = '2.1.336', at = '2026-12-04T00:00:00Z') => ({ attempt, at, block: block(version, at) });

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'relay-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = join(root, 'shared');
  await mkdir(shared);
  return { root, shared, target: join(shared, 'claude-code.observations.json'), declaration: join(shared, 'probing-hosts.json'), lock: join(root, 'state', 'claude-code.json.promote.lock') };
}
/** @param {string} file @param {{harness: string, platform: string, host: string}[]} writers */
const declare = (file, writers) => writeFile(file, `${JSON.stringify({ schema: 1, writers }, null, 2)}\n`);
const exists = (file) => stat(file).then(() => true, () => false);

test('an absent shared file reads empty; a written one returns its blocks in order', async (t) => {
  const { target, declaration, lock } = await scratch(t);
  assert.deepEqual(await readSharedObservations(target, 'claude-code'), []);
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }]);
  const observations = [entry('attempt-1', '2.1.335', '2026-12-03T00:00:00Z'), entry('attempt-2')];
  assert.deepEqual(await promoteObservations({ target, harness: 'claude-code', platform: PLATFORM, host: 'host-a', observations, lock }), { added: 2, total: 2 });
  assert.deepEqual(await readSharedObservations(target, 'claude-code'), observations.map((o) => o.block), 'copied whole: relay commit, cases and context limit unchanged');
  assert.equal((await stat(target)).mode & 0o777, 0o666 & ~process.umask());
  const written = JSON.parse(await readFile(target, 'utf8'));
  assert.deepEqual(written, { schema: 1, harness: 'claude-code', observations });
  assert.deepEqual((await readdir(join(target, '..'))).sort(), ['claude-code.observations.json', 'probing-hosts.json'], 'no temporary file or lock in the synced directory');
});

test('malformed shared files are refused naming the file', async (t) => {
  const { target } = await scratch(t);
  const write = (value) => writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  const cases = [
    ['{', /not JSON/],
    [{ schema: 2, harness: 'claude-code', observations: [] }, /schema 1/],
    [{ schema: 1, harness: 'codex', observations: [] }, /codex/],
    [{ schema: 1, harness: 'claude-code', observations: [], extra: 1 }, /extra/],
    [{ schema: 1, harness: 'claude-code', observations: [{ attempt: 'a', at: 'yesterday', block: block('2.1.336', '2026-12-04') }] }, /at must be a UTC time/],
    [{ schema: 1, harness: 'claude-code', observations: [entry('a'), entry('a', '2.1.337')] }, /attempt "a" appears twice/],
  ];
  for (const [value, message] of cases) {
    await write(value);
    await assert.rejects(readSharedObservations(target, 'claude-code'), (error) => error.code === 'INVALID_STORE' && message.test(error.message) && error.message.includes(target), String(message));
  }
  const bad = entry('b'); bad.block.relayCommit = 'abc';
  await write({ schema: 1, harness: 'claude-code', observations: [bad] });
  await assert.rejects(readSharedObservations(target, 'claude-code'), { code: 'INVALID_QUALIFICATION', message: /relayCommit/ });
});

test('the writer declaration is validated; two hosts for one harness are invalid', async (t) => {
  const { declaration } = await scratch(t);
  await assert.rejects(readWriterDeclaration(declaration), { code: 'UNDECLARED_WRITER', message: /probing-hosts\.json/ });
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }, { harness: 'codex', platform: PLATFORM, host: 'host-a' }]);
  assert.deepEqual((await readWriterDeclaration(declaration)).writers.map((w) => w.harness), ['claude-code', 'codex']);
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }, { harness: 'claude-code', platform: 'darwin', host: 'host-c' }]);
  await assert.rejects(readWriterDeclaration(declaration), { code: 'INVALID_DECLARATION', message: /claude-code.*host-a.*host-c/ });
  for (const value of [{ schema: 2, writers: [] }, { schema: 1, writers: [{ harness: 'claude-code', platform: PLATFORM }] }, { schema: 1, writers: [{ harness: 'opencode', platform: PLATFORM, host: 'x' }] }, { schema: 1, writers: [], more: true }]) {
    await writeFile(declaration, JSON.stringify(value));
    await assert.rejects(readWriterDeclaration(declaration), { code: 'INVALID_DECLARATION' }, JSON.stringify(value));
  }
});

test('only the declared host writes: with the target absent, the declared host creates it and another host refuses first', async (t) => {
  const { target, declaration, lock } = await scratch(t);
  const promote = (host, observations = [entry('attempt-1')]) => promoteObservations({ target, harness: 'claude-code', platform: PLATFORM, host, observations, lock });
  await assert.rejects(promote('host-a'), { code: 'UNDECLARED_WRITER' }, 'no declaration: refused');
  assert.equal(await exists(target), false, 'and nothing written');
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }]);
  await assert.rejects(promote('host-b'), (error) => error.code === 'NOT_DECLARED_WRITER' && /host-a/.test(error.message) && /host-b/.test(error.message));
  assert.equal(await exists(target), false, 'the other host refuses before anything is written');
  await assert.rejects(promoteObservations({ target, harness: 'claude-code', platform: 'darwin', host: 'host-a', observations: [entry('attempt-1')], lock }), { code: 'NOT_DECLARED_WRITER' }, 'the declared host on another platform');
  await assert.rejects(promoteObservations({ target: join(target, '..', 'codex.observations.json'), harness: 'codex', platform: PLATFORM, host: 'host-a', observations: [], lock }), { code: 'UNDECLARED_WRITER', message: /codex/ });
  assert.deepEqual(await promote('host-a'), { added: 1, total: 1 });
  await assert.rejects(promote('host-b', [entry('attempt-9')]), { code: 'NOT_DECLARED_WRITER' });
  assert.deepEqual((await readSharedObservations(target, 'claude-code')).length, 1);
  assert.deepEqual(JSON.parse(await readFile(declaration, 'utf8')).writers, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }], 'the declaration is never edited');
});

test('a declaration naming two hosts for one harness is refused on both hosts before either writes', async (t) => {
  const { target, declaration, lock } = await scratch(t);
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }, { harness: 'claude-code', platform: PLATFORM, host: 'host-b' }]);
  for (const host of ['host-a', 'host-b']) {
    await assert.rejects(promoteObservations({ target, harness: 'claude-code', platform: PLATFORM, host, observations: [entry('attempt-1')], lock }), { code: 'INVALID_DECLARATION' }, host);
    assert.equal(await exists(target), false, `${host} wrote nothing`);
  }
});

test('promotion appends by attempt id, refuses a changed attempt, and refuses another harness\'s file', async (t) => {
  const { target, declaration, lock } = await scratch(t);
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }]);
  const promote = (observations, harness = 'claude-code') => promoteObservations({ target, harness, platform: PLATFORM, host: 'host-a', observations, lock });
  assert.deepEqual(await promote([entry('attempt-1')]), { added: 1, total: 1 });
  assert.deepEqual(await promote([entry('attempt-1'), entry('attempt-2', '2.1.337')]), { added: 1, total: 2 }, 'idempotent by attempt id');
  assert.deepEqual(await promote([entry('attempt-1'), entry('attempt-2', '2.1.337')]), { added: 0, total: 2 });
  const changed = entry('attempt-1'); changed.block.routes[0].contextLimit = 20000;
  await assert.rejects(promote([changed]), { code: 'INVALID_STORE', message: /attempt-1/ });
  const darwin = entry('attempt-3'); darwin.block.platform = 'darwin';
  await assert.rejects(promote([darwin]), { code: 'INVALID_STORE', message: /darwin/ }, 'only the declared platform\'s observations');
  await declare(declaration, [{ harness: 'claude-code', platform: PLATFORM, host: 'host-a' }, { harness: 'codex', platform: PLATFORM, host: 'host-a' }]);
  await assert.rejects(promote([], 'codex'), { code: 'INVALID_STORE', message: /claude-code/ }, 'a claude-code file is not a codex target');
  assert.equal((await readSharedObservations(target, 'claude-code')).length, 2);
});
