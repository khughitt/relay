import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dispatchHook } from '../src/dispatch.js';
import { readSnapshot } from '../src/bus/transaction.js';
import { tempPaths, writeSubscribers } from './fixtures/relay-state.js';
import { agyStore, encodeTrajectoryMetadata } from './fixtures/agy-store.js';
import { CWD, guard, strip, payload, local, hook } from './fixtures/dispatch.js';

// The recorded payloads name /work/project; subscribers run in the event cwd, so point it at a real directory.
const agyFixture = async (name) => (await readFile(new URL(`./fixtures/agy/${name}.json`, import.meta.url), 'utf8')).replaceAll('"/work/project"', JSON.stringify(CWD));
test('agy before-tool guards: deny and allow replies', async (t) => {
  const p = await tempPaths(t), body = await agyFixture('PreToolUse');
  await writeSubscribers(p, [strip(guard('g', 'deny', { harnesses: ['agy'] }))]);
  assert.deepEqual(await hook(p, { harness: 'agy', body }), { stdout: '{"decision":"deny","reason":"denied by fixture"}\n', stderr: 'denied by fixture\n', exitCode: 0 });
  await writeSubscribers(p, [strip(guard('g', 'allow', { harnesses: ['agy'] }))]);
  assert.deepEqual(await hook(p, { harness: 'agy', body }), { stdout: '', stderr: '', exitCode: 0 });
});
test('agy failures exit 0 with diagnostics', async (t) => {
  const p = await tempPaths(t), body = await agyFixture('PreToolUse');
  await writeSubscribers(p, []);
  let r = await hook(p, { harness: 'agy', nativeEvent: 'Stop', body: '{}' });
  assert.equal(r.exitCode, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /INVALID_INPUT/);
  r = await hook(p, { harness: 'agy', nativeEvent: 'SessionStart', body: '{}' });
  assert.equal(r.exitCode, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /INVALID_INPUT/);
  await writeSubscribers(p, [strip(guard('g', 'allow', { harnesses: ['agy'] }))]);
  const broken = { ...p, stateDir: p.subscribersPath, agentsPath: join(p.subscribersPath, 'agents.json'), lockPath: join(p.subscribersPath, 'agents.lock') };
  r = await dispatchHook({ subscribersPath: p.subscribersPath, harness: 'agy', nativeEvent: 'PreToolUse', input: Readable.from([body]) }, { paths: broken, applyOptions: local });
  assert.equal(r.exitCode, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /^registry: IO_ERROR/m);
  await writeSubscribers(p, [strip(guard('g', 'allow'))]);
  r = await dispatchHook({ subscribersPath: p.subscribersPath, harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([payload()]) }, { paths: broken, applyOptions: local });
  assert.equal(r.exitCode, 1); assert.match(r.stderr, /^registry: IO_ERROR/m);
  r = await hook(p, { nativeEvent: 'SessionStart', body: '{}' });
  assert.equal(r.exitCode, 1); assert.match(r.stderr, /INVALID_INPUT/);
});
test('agy PreToolUse with an unloadable subscriber file denies with a relay refusal', async (t) => {
  const p = await tempPaths(t), body = await agyFixture('PreToolUse');
  await writeSubscribers(p, [], { text: 'not json' });
  const r = await hook(p, { harness: 'agy', body });
  assert.equal(r.exitCode, 0); assert.match(r.stdout, /^\{"decision":"deny","reason":"relay refused: /);
});
test('a budget that cannot be planned refuses agy PreToolUse and leaves other harnesses unchanged', async (t) => {
  const p = await tempPaths(t), body = await agyFixture('PreToolUse');
  const r = await hook(p, { harness: 'agy', body, outerMs: 400 });
  assert.equal(r.exitCode, 0); assert.match(r.stdout, /^\{"decision":"deny","reason":"relay refused: /);
  const stop = await hook(p, { harness: 'agy', nativeEvent: 'Stop', body: await agyFixture('Stop'), outerMs: 400 });
  assert.equal(stop.exitCode, 0); assert.equal(stop.stdout, ''); assert.match(stop.stderr, /\S/);
  // An unplannable budget is infrastructure: tool calls fail closed on every harness.
  const claude = await hook(p, { outerMs: 400 });
  assert.equal(claude.exitCode, 2); assert.match(claude.stdout, /"permissionDecision":"deny".*relay refused: USAGE/);
  const idle = await hook(p, { nativeEvent: 'Notification:idle_prompt', body: JSON.stringify({ session_id: 'sess', cwd: CWD }), outerMs: 400 });
  assert.equal(idle.exitCode, 1); assert.equal(idle.stdout, ''); assert.match(idle.stderr, /USAGE/);
});

test('dispatchHook forwards agyAppDataDir from artifactDirectoryPath and falls back to deps.env', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, []);
  const r1 = '0199f000-0000-7000-8000-000000000501';
  const r2 = '0199f000-0000-7000-8000-000000000502';
  const r3 = '0199f000-0000-7000-8000-000000000503';
  const { appData } = agyStore(t, {
    conversation: r1,
    trajectoryMetadata: encodeTrajectoryMetadata({ rootConversationId: r1 }),
  });
  const { DatabaseSync } = await import('node:sqlite');
  for (const id of [r2, r3]) {
    const db = new DatabaseSync(join(appData, 'conversations', `${id}.db`));
    try {
      db.exec('pragma journal_mode = WAL; create table trajectory_metadata_blob (id text DEFAULT "main", data blob)');
      db.prepare('insert into trajectory_metadata_blob (id, data) values (?, ?)').run('main', encodeTrajectoryMetadata({ rootConversationId: id }));
    } finally {
      db.close();
    }
  }

  // R1 finishes with valid artifactDirectoryPath
  await hook(p, {
    harness: 'agy',
    nativeEvent: 'Stop',
    body: JSON.stringify({
      conversationId: r1,
      artifactDirectoryPath: `${appData}/brain/${r1}`,
      workspacePaths: [CWD],
      executionNum: 0,
    }),
  });
  assert.deepEqual(Object.keys((await readSnapshot({ paths: p })).agents), [`agy:${r1}`]);

  // R2 starts with valid artifactDirectoryPath -> retires R1 via payload-derived agyAppDataDir
  const res2 = await hook(p, {
    harness: 'agy',
    nativeEvent: 'SessionStart',
    body: JSON.stringify({
      conversationId: r2,
      artifactDirectoryPath: `${appData}/brain/${r2}`,
      workspacePaths: [CWD],
    }),
    deps: { env: { HOME: '/nonexistent' } },
  });
  assert.deepEqual(res2, { stdout: '', stderr: '', exitCode: 0 });
  assert.deepEqual(Object.keys((await readSnapshot({ paths: p })).agents), [`agy:${r2}`]);

  // R2 finishes, then R3 starts with relative artifactDirectoryPath -> falls back to deps.env.ANTIGRAVITY_APP_DATA_DIR
  await hook(p, {
    harness: 'agy',
    nativeEvent: 'Stop',
    body: JSON.stringify({
      conversationId: r2,
      artifactDirectoryPath: 'relative/brain/' + r2,
      workspacePaths: [CWD],
      executionNum: 0,
    }),
    deps: { env: { ANTIGRAVITY_APP_DATA_DIR: appData } },
  });
  const res3 = await hook(p, {
    harness: 'agy',
    nativeEvent: 'SessionStart',
    body: JSON.stringify({
      conversationId: r3,
      artifactDirectoryPath: 'relative/brain/' + r3,
      workspacePaths: [CWD],
    }),
    deps: { env: { ANTIGRAVITY_APP_DATA_DIR: appData } },
  });
  assert.deepEqual(res3, { stdout: '', stderr: '', exitCode: 0 });
  assert.deepEqual(Object.keys((await readSnapshot({ paths: p })).agents), [`agy:${r3}`]);
});
