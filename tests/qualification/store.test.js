import test from 'node:test';
import assert from 'node:assert/strict';
import promises, { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendObservation, readContractObservations, readStore, recordCutovers, storePath, updateStore } from '../../src/qualification/index.js';
import { parseQualification, qualifyInstall } from '../../src/install/qualification.js';
import { COMMIT, DIGEST, contractBlock, qualificationFor } from '../fixtures/qualification.js';

const ROUTE = { event: 'UserPromptSubmit', role: 'registry', outerMs: 600000 };
async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'relay-contract-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, file: storePath('claude-code', { HOME: root, RELAY_STATE_DIR: join(root, 'state') }) };
}
const block = (version, at, over = {}) => {
  const value = contractBlock({ harness: 'claude-code', version, routes: [ROUTE], at });
  Object.assign(value.routes[0], over);
  return value;
};

test('the store sits under relay\'s state directory, one file per harness', () => {
  assert.equal(storePath('codex', { HOME: '/home/u', RELAY_STATE_DIR: '/run/relay' }), '/run/relay/qualification/codex.json');
  assert.equal(storePath('claude-code', { HOME: '/home/u', XDG_STATE_HOME: '/home/u/state' }), '/home/u/state/relay/qualification/claude-code.json');
  assert.equal(storePath('claude-code', { HOME: '/home/u' }), '/home/u/.local/state/relay/qualification/claude-code.json');
  assert.throws(() => storePath('opencode', { HOME: '/home/u' }), { code: 'INVALID_QUALIFICATION' });
});

test('an absent store reads empty; appending creates a private file and keeps every observation', async (t) => {
  const { file } = await scratch(t);
  assert.deepEqual(await readStore(file, 'claude-code'), { schema: 1, harness: 'claude-code', observations: [], attempts: {}, resets: [], alarms: [], cutovers: [] });
  await appendObservation(file, 'claude-code', { attempt: 'attempt-1', at: '2026-12-04T00:00:00Z', block: block('2.1.336', '2026-12-04T00:00:00Z') });
  await appendObservation(file, 'claude-code', { attempt: 'attempt-2', at: '2026-12-05T00:00:00Z', block: block('2.1.336', '2026-12-05T00:00:00Z') });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(file, '..'))).mode & 0o777, 0o700);
  const store = await readStore(file, 'claude-code');
  assert.deepEqual(store.observations.map((o) => [o.attempt, o.block.version, o.block.routes[0].decode.at]),
    [['attempt-1', '2.1.336', '2026-12-04T00:00:00Z'], ['attempt-2', '2.1.336', '2026-12-05T00:00:00Z']], 'the same version twice: both kept, in order');
  assert.equal((await readContractObservations(file, 'claude-code')).length, 2);
  assert.deepEqual((await readdir(join(file, '..'))).sort(), ['claude-code.json'], 'no temporary or lock file is left behind');
});

test('a directory fsync failure is reported as IO_ERROR with its cause', async (t) => {
  const { file } = await scratch(t);
  const open = promises.open;
  const failure = Object.assign(new Error('directory sync failed'), { code: 'EIO' });
  const opened = t.mock.method(promises, 'open', async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === join(file, '..')) handle.sync = async () => { throw failure; };
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(updateStore(file, 'claude-code', (store) => store), {
      code: 'IO_ERROR', message: `cannot write contract store ${file}`, cause: failure,
    });
  } finally {
    opened.mock.restore();
    syncBuiltinESMExports();
  }
});

test('observations and cutovers are append-only, and the store holds contract observations only', async (t) => {
  const { file } = await scratch(t);
  await appendObservation(file, 'claude-code', { attempt: 'attempt-1', at: '2026-12-04T00:00:00Z', block: block('2.1.336', '2026-12-04T00:00:00Z') });
  await assert.rejects(updateStore(file, 'claude-code', (store) => { store.observations[0].block.routes[0].decode.status = 'drift'; return store; }),
    { code: 'INVALID_STORE', message: /append-only/ });
  await assert.rejects(updateStore(file, 'claude-code', (store) => { store.observations = []; return store; }), { code: 'INVALID_STORE', message: /append-only/ });
  const latency = block('2.1.336', '2026-12-04T00:00:00Z'); latency.routes[0].latency = { status: 'passed', evidence: ['host=host-a outerMs=20000'] };
  await assert.rejects(appendObservation(file, 'claude-code', { attempt: 'attempt-2', at: '2026-12-04T00:00:00Z', block: latency }), { code: 'INVALID_QUALIFICATION', message: /latency/ }, 'never a build result');
  const carried = block('2.1.336', '2026-12-04T00:00:00Z'); carried.routes[0].decode = { status: 'passed', at: '2026-12-04', evidence: ['x'], provenance: 'carried', from: { version: '2.1.335', at: '2026-12-03' } };
  await assert.rejects(appendObservation(file, 'claude-code', { attempt: 'attempt-2', at: '2026-12-04T00:00:00Z', block: carried }), { code: 'INVALID_QUALIFICATION', message: /carried/ });
  await assert.rejects(appendObservation(file, 'claude-code', { attempt: '', at: '2026-12-04T00:00:00Z', block: block('2.1.336', '2026-12-04') }), { code: 'INVALID_STORE', message: /attempt/ });
  await recordCutovers(file, 'claude-code', [{ target: '/home/u/.claude/settings.json', artifact: '/home/u/cutover.json', recoveryCommand: "'/usr/bin/node' '/prior/relay.js' rollback --artifact '/home/u/cutover.json'", at: '2026-12-04T01:00:00Z' }]);
  await assert.rejects(updateStore(file, 'claude-code', (store) => { store.cutovers[0].recoveryCommand = 'true'; return store; }), { code: 'INVALID_STORE', message: /append-only/ });
  await assert.rejects(recordCutovers(file, 'claude-code', [{ target: 'settings.json', artifact: '/a.json', recoveryCommand: 'x', at: '2026-12-04T01:00:00Z' }]), { code: 'INVALID_STORE', message: /absolute/ });
  assert.equal((await readStore(file, 'claude-code')).cutovers.length, 1);
});

test('the locked update primitive serializes writers and carries attempts and alarms', async (t) => {
  const { file } = await scratch(t);
  await Promise.all(Array.from({ length: 6 }, (_, i) => appendObservation(file, 'claude-code',
    { attempt: `attempt-${i}`, at: `2026-12-04T00:00:0${i}Z`, block: block('2.1.336', `2026-12-04T00:00:0${i}Z`) })));
  assert.deepEqual((await readStore(file, 'claude-code')).observations.map((o) => o.attempt).sort(), Array.from({ length: 6 }, (_, i) => `attempt-${i}`));
  const next = await updateStore(file, 'claude-code', (store) => {
    store.attempts['2.1.336'] = { interactive: [{ id: 'attempt-0', started: '2026-12-04T00:00:00Z', outcome: 'running' }] };
    store.alarms.push({ id: 'alarm-1', kind: 'cannot-run', version: '2.1.336' });
    return store;
  });
  assert.equal(next.attempts['2.1.336'].interactive[0].outcome, 'running');
  assert.deepEqual((await readStore(file, 'claude-code')).alarms, [{ id: 'alarm-1', kind: 'cannot-run', version: '2.1.336' }]);
  await assert.rejects(updateStore(file, 'claude-code', (store) => { store.attempts = { '2.1.336': { interactive: 'running' } }; return store; }), { code: 'INVALID_STORE' });
  await assert.rejects(updateStore(file, 'claude-code', (store) => ({ ...store, extra: true })), { code: 'INVALID_STORE', message: /extra/ });
});

test('a store with loose permissions, another harness or another schema refuses', async (t) => {
  const { file } = await scratch(t);
  await appendObservation(file, 'claude-code', { attempt: 'attempt-1', at: '2026-12-04T00:00:00Z', block: block('2.1.336', '2026-12-04') });
  await chmod(file, 0o644);
  await assert.rejects(readStore(file, 'claude-code'), { code: 'IO_ERROR', message: /0600 file in a 0700 directory/ });
  await chmod(file, 0o600);
  await assert.rejects(readStore(file, 'codex'), { code: 'INVALID_STORE', message: /claude-code/ });
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), schema: 2 }), { mode: 0o600 });
  await assert.rejects(readStore(file, 'claude-code'), { code: 'INVALID_STORE', message: /schema 1/ });
  await writeFile(file, '{', { mode: 0o600 });
  await assert.rejects(readStore(file, 'claude-code'), { code: 'INVALID_STORE', message: /JSON/ });
});

test('a host store observation changes the verdict the committed record alone gives', async (t) => {
  const { file } = await scratch(t);
  const record = parseQualification(JSON.stringify(qualificationFor({ harness: 'claude-code', version: '2.1.335', routes: [ROUTE] })));
  const install = async () => qualifyInstall({ harness: 'claude-code', subscribers: { schema: 3, searchPath: [], subscribers: [] }, bindings: [{ event: 'UserPromptSubmit', outerMs: 600000 }],
    qualification: record, observations: await readContractObservations(file, 'claude-code'),
    target: { harness: 'claude-code', version: '2.1.336', mode: 'interactive', platform: process.platform, relayCommit: COMMIT, configDigest: DIGEST } });
  assert.equal((await install()).warnings.length, 1, 'an empty store: carried from 2.1.335');
  await appendObservation(file, 'claude-code', { attempt: 'attempt-1', at: '2026-12-04T00:00:00Z', block: block('2.1.336', '2026-12-04T00:00:00Z') });
  assert.deepEqual((await install()).warnings, [], 'observed at 2.1.336 by the host probe');
  const drift = block('2.1.336', '2026-12-05T00:00:00Z'); drift.routes[0].decode = { status: 'drift', at: '2026-12-05T00:00:00Z', evidence: ['a field changed type'] };
  await appendObservation(file, 'claude-code', { attempt: 'attempt-2', at: '2026-12-05T00:00:00Z', block: drift });
  await assert.rejects(install(), { code: 'UNQUALIFIED_ROUTE', message: /decode drifted at 2\.1\.336/ });
});
