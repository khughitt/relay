import test from 'node:test';
import assert from 'node:assert/strict';
import net from "node:net";
import { openInbox } from "../src/serve/inbox.js";
import { serveSocket } from "../src/serve/socket.js";
import { addressedQuestion, addressedRegistry, HANDLE } from "./helpers/interaction.js";
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { readFile, access, mkdir, writeFile, symlink } from 'node:fs/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dispatchHook, reconcile } from '../src/dispatch.js';
import { withLock } from '../src/bus/lock.js';
import { createProcessOps } from '../src/bus/proc.js';
import { readSnapshot, applyEvent } from '../src/bus/transaction.js';
import { normalizeEvent } from '../src/adapters/index.js';
import { relayError } from '../src/protocol.js';
import { CONTEXT_LIMIT } from '../src/adapters/reply.js';
import { RECONCILE } from '../src/subscribers.js';
import { subscriberConfig, TEST_SEARCH_PATH, tempPaths, writeSubscribers } from './helpers/fixture.js';
import { agyStore, encodeTrajectoryMetadata } from './helpers/agy-store.js';
import { processMarker, noneMarked, reapMarked } from './helpers/survivors.js';

const fixture = new URL('./fixtures/subscriber.js', import.meta.url).pathname;
const argv = (mode, ...rest) => ['node', fixture, mode, ...rest];
// Subscribers run in the event cwd and resolve against it, so the payload cwd is a real, non-repository directory.
const CWD = realpathSync(mkdtempSync(join(tmpdir(), 'relay-cwd-')));
test.after(() => rmSync(CWD, { recursive: true, force: true }));
const guard = (name, mode, over = {}) => ({ name, role: 'guard', kinds: ['before-tool'], harnesses: ['claude-code', 'codex'], argv: argv(mode, ...(over.file ? [over.file] : [])), timeoutMs: 3000, ...over, file: undefined });
const observer = (name, mode, over = {}) => ({ name, role: 'observer', registry: 'snapshot', kinds: ['before-tool'], argv: argv(mode, ...(over.file ? [over.file] : [])), timeoutMs: 3000, ...over, file: undefined });
const strip = (s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined));
const payload = (over = {}) => JSON.stringify({ session_id: 'sess', cwd: CWD, tool_name: 'Bash', tool_input: { command: 'echo PRIVATE_COMMAND' }, ...over });
const local = { resolveSessionPid: () => process.pid, gitContext: async () => ({ remote: null, repoRoot: null }) };
async function hook(p, { harness = 'claude-code', nativeEvent = 'PreToolUse', body = payload(), outerMs, subscribersPath, deps = {} } = {}) {
  return dispatchHook({ harness, nativeEvent, input: Readable.from([Buffer.from(body)]), outerMs, subscribersPath }, { paths: p, applyOptions: local, ...deps });
}
const denyOut = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":';
const absent = async (path) => access(path).then(() => false, () => true);
const published = { snapshot: { schema: 2, generation: '00000000-0000-4000-8000-000000000000', revision: 1, agents: {} }, changed: true, reaped: [], diagnostics: [] };
const slow = (value, ms) => () => new Promise((resolve) => setTimeout(() => resolve(value), ms));

test('no subscribers: the event publishes and the reply is an empty allow', async (t) => {
  const p = await tempPaths(t);
  const r = await hook(p);
  assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 });
  const snapshot = await readSnapshot({ paths: p });
  assert.equal(snapshot.agents['claude-code:sess'].state, 'working');
  assert.equal((await readFile(p.agentsPath, 'utf8')).includes('PRIVATE_COMMAND'), false);
});

test('guards run in order before any registry work and the first denial wins', async (t) => {
  const p = await tempPaths(t), files = ['a', 'b', 'c'].map((n) => join(p.stateDir, '..', `${n}.json`));
  await writeSubscribers(p, [strip(guard('a', 'record', { file: files[0] })), guard('b', 'deny'), strip(guard('c', 'record', { file: files[2] })), guard('d', 'context')].map(strip));
  const started = performance.now(), r = await hook(p);
  assert.equal(r.exitCode, 2); assert.equal(r.stdout, `${denyOut}"denied by fixture"}}\n`); assert.equal(r.stderr, 'denied by fixture\n');
  assert.ok(await absent(p.agentsPath), 'a denial never touches the registry');
  assert.ok(await absent(p.lockPath));
  const seen = JSON.parse(await readFile(files[0], 'utf8'));
  assert.deepEqual(Object.keys(seen).sort(), ['event', 'registry', 'schema', 'subscriber', 'type']);
  assert.equal(seen.schema, 2); assert.equal(seen.subscriber, 'a'); assert.equal(seen.type, 'event');
  assert.deepEqual(seen.registry, { status: 'not-requested' });
  assert.deepEqual(seen.event.tool, { name: { status: 'valid', value: 'Bash' }, id: { status: 'missing' } });
  assert.deepEqual(seen.event.private, { toolInput: { status: 'valid', value: { command: 'echo PRIVATE_COMMAND' } }, command: { status: 'valid', value: 'echo PRIVATE_COMMAND' } });
  assert.equal((await readFile(files[2], 'utf8')).length > 0, true, 'guards after a denial still run');
  assert.ok(performance.now() - started < 3000);
});

test('allow replies concatenate context in configuration order and honor the channel', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [guard('one', 'context', { argv: argv('context', 'one') }), guard('two', 'allow'), guard('three', 'context', { argv: argv('context', 'three') })].map(strip));
  const r = await hook(p);
  assert.deepEqual(r, { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"context from one\\ncontext from three"}}\n', stderr: '', exitCode: 0 });
  await writeSubscribers(p, [strip(guard('prompt', 'context', { kinds: ['prompt'], argv: argv('context', 'p') }))]);
  const prompt = await hook(p, { nativeEvent: 'UserPromptSubmit', body: JSON.stringify({ session_id: 'sess', cwd: CWD }) });
  assert.equal(prompt.stdout, '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"context from p"}}\n');
  await writeSubscribers(p, [strip(guard('stop', 'context', { kinds: ['turn-end'] }))]);
  const stop = await hook(p, { nativeEvent: 'Stop', body: JSON.stringify({ session_id: 'sess', cwd: CWD }) });
  assert.equal(stop.exitCode, 2); assert.match(stop.stdout, /^\{"decision":"block","reason":"relay refused: UNSUPPORTED_REPLY: /);
  const retried = await hook(p, { nativeEvent: 'Stop', body: JSON.stringify({ session_id: 'sess', cwd: CWD, stop_hook_active: true }) });
  assert.deepEqual([retried.exitCode, retried.stdout], [0, ''], 'a reply error is infrastructure: a validated retry is not blocked again');
  assert.match(retried.stderr, /UNSUPPORTED_REPLY/);
});

test('every guard failure relay survives is a native refusal', async (t) => {
  const p = await tempPaths(t), marker = processMarker();
  t.after(() => reapMarked(marker));
  const cases = [['hang', 'GUARD_FAILED', { timeoutMs: 300, argv: argv('hang', marker) }], ['crash', 'GUARD_FAILED'], ['garbage', 'INVALID_REPLY'], ['extra-field', 'INVALID_REPLY'],
    ['unreasoned', 'INVALID_REPLY'], ['big-context', 'INVALID_REPLY'], ['big', 'GUARD_FAILED'], ['missing', 'EXECUTABLE_NOT_FOUND', { argv: ['relay-nonexistent-guard'] }]];
  for (const [mode, code, over = {}] of cases) {
    await writeSubscribers(p, [strip(guard('g', mode, over))]);
    const r = await hook(p);
    assert.equal(r.exitCode, 2, mode); assert.ok(r.stdout.startsWith(`${denyOut}"relay refused: ${code}: `), `${mode}: ${r.stdout}`);
    assert.equal(r.stderr, `${JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason}\n`);
    assert.ok(await absent(p.agentsPath), mode);
  }
  await noneMarked(marker);
  await writeSubscribers(p, [strip(guard('g', 'deny-context'))]);
  const r = await hook(p); assert.equal(r.stdout, `${denyOut}"denied by fixture"}}\n`);
});

test('oversized dispatcher errors use bounded classified refusals before registry work', async (t) => {
  const p = await tempPaths(t), neverApply = async () => assert.fail('a refusal never reaches the registry');
  await writeSubscribers(p, [strip(guard('g', 'huge-field'))]);
  let r = await hook(p, { deps: { apply: neverApply } });
  let reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  // The unexpected field's name is the subscriber's output and is never echoed.
  assert.deepEqual(r, { stdout: `${denyOut}"relay refused: INVALID_REPLY: guard g: unexpected reply field"}}\n`, stderr: 'relay refused: INVALID_REPLY: guard g: unexpected reply field\n', exitCode: 2 });
  assert.ok(reason.length <= CONTEXT_LIMIT);

  for (const subscriber of [guard('x'.repeat(60000), 'allow'), { ...guard('g', 'allow'), ['x'.repeat(60000)]: true }]) {
    await writeSubscribers(p, [strip(subscriber)]);
    r = await hook(p, { deps: { run: async () => assert.fail('invalid configuration never runs a guard'), apply: neverApply } });
    reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
    assert.deepEqual(r, { stdout: `${denyOut}"relay refused: INVALID_CONFIG"}}\n`, stderr: 'relay refused: INVALID_CONFIG\n', exitCode: 2 });
    assert.ok(reason.length <= CONTEXT_LIMIT);
  }
  assert.ok(await absent(p.agentsPath));
});

test('mixed allow and deny with an erroring guard still refuses with the denial reason', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [guard('a', 'allow'), guard('b', 'crash'), guard('c', 'deny')].map(strip));
  const r = await hook(p); assert.equal(r.stdout, `${denyOut}"denied by fixture"}}\n`);
  await writeSubscribers(p, [guard('a', 'allow'), guard('b', 'crash')].map(strip));
  assert.match((await hook(p)).stdout, /relay refused: GUARD_FAILED: guard b exited 3/);
});

test('tool input beyond its structural bound refuses without invoking the guard', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'guard-ran');
  await writeSubscribers(p, [strip(guard('deep', 'record', { file }))]);
  const nested = `${'['.repeat(10000)}0${']'.repeat(10000)}`;
  const body = `{"session_id":"sess","cwd":${JSON.stringify(CWD)},"tool_name":"Bash","tool_input":{"nested":${nested}}}`;
  const r = await hook(p, { body });
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /relay refused: INVALID_INPUT/);
  assert.ok(await absent(file));
  assert.ok(await absent(p.agentsPath));
});

test('oversize tool input refuses only where a matching guard would need it', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'guard-ran');
  const body = JSON.stringify({ session_id: 'sess', cwd: CWD, tool_name: 'Write', tool_input: { file_path: '/tmp/big', content: 'x'.repeat(1536 * 1024) } });
  const none = await hook(p, { body });
  assert.deepEqual(none, { stdout: '', stderr: '', exitCode: 0 }, 'no guard: the write is not refused and the event publishes');
  assert.equal((await readSnapshot({ paths: p })).agents['claude-code:sess'].state, 'working');
  await writeSubscribers(p, [strip(guard('bash-only', 'record', { file, tools: ['Bash'] }))]);
  assert.equal((await hook(p, { body })).exitCode, 0, 'a guard whose tool filter does not match does not refuse');
  assert.ok(await absent(file));
  await writeSubscribers(p, [strip(guard('writes', 'record', { file, tools: ['Write'] }))]);
  const guarded = await hook(p, { body });
  assert.equal(guarded.exitCode, 2); assert.match(guarded.stdout, /relay refused: INVALID_INPUT/);
  assert.ok(await absent(file), 'the matching guard is not invoked with input it cannot be given');
});

test('a rejected guard invocation does not outrank a later denial', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [guard('broken', 'allow'), guard('deny', 'deny')].map(strip));
  let calls = 0;
  const run = async () => {
    if (++calls === 1) throw new Error('runner rejected');
    return { status: 'exited', exitCode: 0, signal: null, stdout: '{"decision":"deny","reason":"denied by fixture"}', stderr: '' };
  };
  const r = await hook(p, { deps: { run } });
  assert.equal(calls, 2);
  assert.equal(r.stdout, `${denyOut}"denied by fixture"}}\n`);
  assert.ok(await absent(p.agentsPath));
});

test('an expired deadline refuses before running the remaining guards', async (t) => {
  const p = await tempPaths(t), never = join(p.stateDir, '..', 'never');
  await writeSubscribers(p, [strip(guard('slow', 'slow', { argv: argv('slow', '400'), timeoutMs: 150 })), strip(guard('never', 'record', { file: never, timeoutMs: 100 }))]);
  const late = await hook(p, { outerMs: 20000, deps: { clock: (() => { let n = 0; return () => (n += 4000); })() } });
  assert.equal(late.exitCode, 2); assert.match(late.stdout, /relay refused: (DEADLINE_EXCEEDED|INPUT_TIMEOUT)/);
  assert.ok(await absent(never), 'no guard started after the deadline');
  // never must outlast a real Node startup under load; outerMs 20000 gives subscribersMs 6334 >= 250 + 500 + (150 + 500) + (2000 + 500).
  await writeSubscribers(p, [strip(guard('slow', 'slow', { argv: argv('slow', '400'), timeoutMs: 150 })), strip(guard('never', 'record', { file: never, timeoutMs: 2000 }))]);
  const r = await hook(p, { outerMs: 20000 });
  assert.equal(r.exitCode, 2); assert.match(r.stdout, /GUARD_FAILED: guard slow timeout/);
  assert.equal(await absent(never), false);
});

test('Stop denial continues the turn and guards see stopHookActive', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'stop.json');
  await writeSubscribers(p, [strip(guard('see', 'record', { kinds: ['turn-end'], file })), strip(guard('stop', 'deny', { kinds: ['turn-end'] }))]);
  const r = await hook(p, { harness: 'codex', nativeEvent: 'Stop', body: JSON.stringify({ session_id: 'sess', cwd: CWD, stop_hook_active: true }) });
  assert.deepEqual(r, { stdout: '{"decision":"block","reason":"denied by fixture"}\n', stderr: 'denied by fixture\n', exitCode: 2 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).event.facts.stopHookActive, { status: 'valid', value: true });
  await writeSubscribers(p, [strip(guard('stop', 'deny-context', { kinds: ['turn-end'] }))]);
  const kept = await hook(p, { harness: 'claude-code', nativeEvent: 'Stop', body: JSON.stringify({ session_id: 'sess', cwd: CWD }) });
  assert.deepEqual(kept, { stdout: '{"decision":"block","reason":"denied by fixture"}\n', stderr: 'denied by fixture\n', exitCode: 2 });
});

test('guard results survive missing storage, broken enrichment and lock exhaustion', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [strip(guard('g', 'allow'))]);
  const broken = { ...p, stateDir: p.subscribersPath, agentsPath: join(p.subscribersPath, 'agents.json'), lockPath: join(p.subscribersPath, 'agents.lock') };
  let r = await dispatchHook({ harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([payload()]) }, { paths: broken, applyOptions: local });
  assert.equal(r.exitCode, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /^registry: IO_ERROR/m);
  r = await hook(p, { deps: { apply: async () => { throw relayError('GIT_ERROR', 'git exploded'); } } });
  assert.equal(r.exitCode, 1); assert.match(r.stderr, /registry: GIT_ERROR/);
  await writeSubscribers(p, [strip(guard('g', 'deny'))]);
  r = await hook(p, { deps: { apply: async () => assert.fail('a denial never reaches the registry') } });
  assert.equal(r.exitCode, 2);
  await writeSubscribers(p, [strip(guard('g', 'allow', { timeoutMs: 50 }))]);
  let release; const held = new Promise((resolve) => { release = resolve; });
  const holder = withLock(p.lockPath, async () => { await held; }, { deadline: performance.now() + 20000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  let pending;
  // Exercise lock exhaustion without spending the guard budget on subprocess startup.
  // 5000 ms is about the smallest outer budget admitting one subscriber; its registry share is 1666 ms.
  r = await hook(p, { outerMs: 5000, deps: {
    run: async () => ({ status: 'exited', exitCode: 0, signal: null, stdout: '{"decision":"allow"}', stderr: '' }),
    apply: (...args) => (pending = applyEvent(...args)),
  } });
  release(); await holder; await Promise.allSettled([pending]);
  assert.equal(r.stdout, ''); assert.match(r.stderr, /registry: (LOCK_TIMEOUT|DEADLINE_EXCEEDED)/); assert.equal(r.exitCode, 1);
});

test('a deadline during lock reclamation leaves the guard for operator repair', async (t) => {
  const p = await tempPaths(t), ops = createProcessOps(), mine = ops.handleOf(process.pid);
  await fs.mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(p.lockPath, JSON.stringify({ schema: 1, nonce: randomUUID(), holder: { ...mine, start: String(BigInt(mine.start) + 1n) } }), { mode: 0o600 });
  let finishUnlink; const gate = new Promise((resolve) => { finishUnlink = resolve; });
  const io = { ...fs, unlink: async (path) => { if (path === p.lockPath) await gate; return fs.unlink(path); } };
  const r = await hook(p, { outerMs: 1000, deps: { applyOptions: { ...local, io } } });
  assert.equal(r.exitCode, 1); assert.match(r.stderr, /registry: DEADLINE_EXCEEDED/);
  assert.equal(await absent(p.reclaimPath), false, 'the reclaim guard is still held where relay would have exited');
  const other = { ...mine, start: String(BigInt(mine.start) + 2n) };
  const later = { ...ops, handleOf: () => other, probe: (h) => (isDeepStrictEqual(h, other) ? { status: 'alive', reason: 'test' } : { status: 'dead', reason: 'test' }) };
  await assert.rejects(applyEvent(normalizeEvent('claude-code', 'PreToolUse', payload()), { ...local, paths: p, processOps: later, deadline: performance.now() + 500 }), { code: 'LOCK_REPAIR_REQUIRED' });
  finishUnlink(); await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(await absent(p.reclaimPath));
});

test('path resolution failures are refusals, not startup errors', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [strip(guard('g', 'allow'))]);
  const env = { ...process.env, RELAY_STATE_DIR: 'relative' };
  let r = await dispatchHook({ harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([payload()]) }, { env, applyOptions: local });
  assert.equal(r.exitCode, 2); assert.match(r.stdout, /relay refused: INVALID_INPUT: expected absolute directory/);
  r = await dispatchHook({ harness: 'claude-code', nativeEvent: 'SessionStart', input: Readable.from([JSON.stringify({ session_id: 's', cwd: CWD })]) }, { env, applyOptions: local });
  assert.deepEqual(r, { stdout: '', stderr: 'INVALID_INPUT: expected absolute directory\n', exitCode: 1 });
});

test('a flagless invalid HOME does not retain the configuration deadline timer', async () => {
  const script = `import { dispatchHook } from ${JSON.stringify(new URL('../src/dispatch.js', import.meta.url).href)};
import { Readable } from 'node:stream';
const result = await dispatchHook({ harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from(['{}']) }, { env: { HOME: 'relative' } });
process.exitCode = result.exitCode;`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'ignore' });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 1000);
    child.once('exit', (status) => { clearTimeout(timer); resolve(status); });
  });
  assert.equal(code, 2);
});

test('an explicit subscriber path is loaded from that file, not the environment', async (t) => {
  const p = await tempPaths(t), other = await tempPaths(t);
  await writeSubscribers(other, [guard('g', 'deny')]);
  const r = await hook(p, { subscribersPath: other.subscribersPath });
  assert.equal(r.exitCode, 2); assert.ok(r.stdout.startsWith(denyOut));
  const absent = await hook(p, { subscribersPath: p.subscribersPath });
  assert.equal(absent.exitCode, 2); assert.match(absent.stdout, /relay refused: INVALID_CONFIG: subscriber config .* does not exist/);
  const start = await hook(p, { nativeEvent: 'SessionStart', body: JSON.stringify({ session_id: 'sess', cwd: CWD }), subscribersPath: p.subscribersPath });
  assert.deepEqual([start.exitCode, start.stdout], [1, '']); assert.match(start.stderr, /INVALID_CONFIG/);
});

test('an unusable environment cannot reach the policy phase when the path is explicit', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [guard('g', 'deny'), guard('h', 'context')]);
  const bad = { PATH: process.env.PATH, HOME: 'relative', XDG_CONFIG_HOME: 'relative', XDG_STATE_HOME: 'relative' };
  const denied = await hook(p, { subscribersPath: p.subscribersPath, deps: { paths: undefined, env: bad } });
  assert.equal(denied.exitCode, 2); assert.ok(denied.stdout.startsWith(denyOut));
  await writeSubscribers(p, [guard('h', 'context')]);
  const allowed = await hook(p, { subscribersPath: p.subscribersPath, deps: { paths: undefined, env: bad } });
  // Context is read only on exit 0, so a reply carrying context keeps exit 0 when publication fails.
  assert.equal(allowed.exitCode, 0); assert.match(allowed.stdout, /additionalContext/); assert.match(allowed.stderr, /^registry: INVALID_INPUT/m);
  const flagless = await hook(p, { deps: { paths: undefined, env: bad } });
  assert.equal(flagless.exitCode, 2); assert.match(flagless.stdout, /relay refused: INVALID_INPUT/);
});

test('slow configuration loading and publication end at the deadline', async (t) => {
  const p = await tempPaths(t), empty = subscriberConfig([]);
  let started = performance.now();
  let r = await hook(p, { outerMs: 500, deps: { loadConfig: slow(empty, 650) } });
  assert.equal(r.exitCode, 2); assert.match(r.stdout, /relay refused: DEADLINE_EXCEEDED: subscriber configuration did not load before the deadline/);
  assert.ok(performance.now() - started < 500);
  r = await hook(p, { nativeEvent: 'Notification:idle_prompt', body: JSON.stringify({ session_id: 'sess', cwd: CWD }), outerMs: 500, deps: { loadConfig: slow(empty, 650) } });
  assert.deepEqual(r, { stdout: '', stderr: 'DEADLINE_EXCEEDED: subscriber configuration did not load before the deadline\n', exitCode: 1 });
  started = performance.now();
  r = await hook(p, { outerMs: 500, deps: { apply: slow(published, 650) } });
  assert.deepEqual(r, { stdout: '', stderr: 'registry: DEADLINE_EXCEEDED: registry publication did not finish before the deadline\n', exitCode: 1 });
  assert.ok(performance.now() - started < 500);
  await new Promise((resolve) => setTimeout(resolve, 700));
});

test('configuration errors refuse on guard-capable events and report on the rest', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [], { text: '{ broken' });
  let r = await hook(p); assert.equal(r.exitCode, 2); assert.match(r.stdout, /relay refused: INVALID_CONFIG/);
  r = await hook(p, { nativeEvent: 'Notification:idle_prompt', body: JSON.stringify({ session_id: 'sess', cwd: CWD }) });
  assert.equal(r.exitCode, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /^INVALID_CONFIG: /);
  await writeSubscribers(p, [strip(guard('g', 'allow', { timeoutMs: 5000 }))]);
  r = await hook(p, { outerMs: 1000 }); assert.match(r.stdout, /relay refused: INVALID_CONFIG: subscribers for claude-code before-tool need 5750 ms/);
  r = await hook(p, { body: '{"session_id":"sess"}' }); assert.match(r.stdout, /relay refused: INVALID_INPUT/);
  r = await hook(p, { body: 'x'.repeat(5 * 1024 * 1024) }); assert.match(r.stdout, /relay refused: INPUT_TOO_LARGE/);
  r = await hook(p, { harness: 'codex', nativeEvent: 'Interrupt', body: '{}' }); assert.deepEqual(r, { stdout: '', stderr: 'UNSUPPORTED_EVENT: unsupported harness event\n', exitCode: 1 });
  r = await hook(p, { harness: 'codex', nativeEvent: 'SessionEnd', outerMs: 4000, body: '{}' }); assert.match(r.stderr, /^USAGE: codex SessionEnd allows at most 3000/); assert.equal(r.exitCode, 1);
  r = await hook(p, { harness: 'vim', body: '{}' }); assert.match(r.stderr, /^UNSUPPORTED_HARNESS/);
});

test('a guard dispatch refuses a file of an earlier schema and one whose search path is malformed', async (t) => {
  const p = await tempPaths(t);
  for (const [config, message] of [[{ schema: 2, subscribers: [guard('g', 'allow')] }, /relay refused: INVALID_CONFIG: subscriber config schema 2 is no longer read/],
    [subscriberConfig([guard('g', 'allow')], ['bin']), /relay refused: INVALID_CONFIG: searchPath\[0\]/]]) {
    await writeSubscribers(p, [], { text: JSON.stringify(config) });
    const r = await hook(p);
    assert.equal(r.exitCode, 2); assert.match(r.stdout, message);
  }
});

test('tool filters select guards and the tool input never leaks into stderr or stdout', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'edit.json');
  await writeSubscribers(p, [strip(guard('bash', 'deny', { tools: ['Bash'] })), strip(guard('edit', 'record', { tools: ['Edit'], file }))]);
  const r = await hook(p, { body: payload({ tool_name: 'Edit', tool_input: { file_path: '/x', secret: 'PRIVATE_INPUT' } }) });
  assert.equal(r.exitCode, 0); assert.equal((r.stdout + r.stderr).includes('PRIVATE_INPUT'), false);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).event.private.toolInput.value.secret, 'PRIVATE_INPUT');
  assert.equal((await readFile(p.agentsPath, 'utf8')).includes('PRIVATE_INPUT'), false);
});

test('observers get sanitized metadata after publication and cannot touch the reply', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'observed.json');
  process.env.RELAY_TEST_MARKER = 'hook-environment'; t.after(() => { delete process.env.RELAY_TEST_MARKER; });
  await writeSubscribers(p, [strip(observer('rec', 'record', { file })), strip(observer('noisy', 'noisy')), strip(observer('env', 'env', { file: join(p.stateDir, '..', 'env') }))]);
  const r = await hook(p);
  assert.equal(r.stdout, ''); assert.equal(r.exitCode, 0);
  assert.equal(r.stderr, 'noisy: observer noise\n');
  const seen = JSON.parse(await readFile(file, 'utf8')), snapshot = await readSnapshot({ paths: p });
  assert.deepEqual(seen, { schema: 2, type: 'event', subscriber: 'rec',
    event: { schema: 2, kind: 'before-tool', harness: 'claude-code', nativeEvent: 'PreToolUse', cwd: CWD,
      identity: { status: 'valid', value: { agentId: 'claude-code:sess', sessionId: 'sess' } }, facts: {},
      tool: { name: { status: 'valid', value: 'Bash' }, id: { status: 'missing' } }, private: {} },
    registry: { status: 'ready', generation: snapshot.generation, revision: 1 } });
  assert.equal(JSON.stringify(seen).includes('PRIVATE_COMMAND'), false);
  assert.equal(JSON.stringify(seen).includes('hook-environment'), false);
  assert.equal(await readFile(join(p.stateDir, '..', 'env'), 'utf8'), 'hook-environment');
});

test('a slow observer never delays a denial and observers run only within their budget', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'after.json');
  await writeSubscribers(p, [strip(observer('slow', 'slow', { argv: argv('slow', '4000'), timeoutMs: 5000 })), strip(guard('g', 'deny'))]);
  let started = performance.now(); let r = await hook(p);
  assert.equal(r.exitCode, 2); assert.ok(performance.now() - started < 2000, 'the denial returned before the observer could run');
  const marker = processMarker(); t.after(() => reapMarked(marker));
  await writeSubscribers(p, [strip(observer('hang', 'hang', { argv: argv('hang', marker), timeoutMs: 150 })), strip(observer('quick', 'slow', { argv: argv('slow', '10'), timeoutMs: 150 })), strip(observer('after', 'record', { file, timeoutMs: 2000 }))]);
  // after's budget must outlast a real Node startup under load; subscribersMs 6334 covers 250 + 500 + (150 + 500) * 2 + (2000 + 500)
  started = performance.now(); r = await hook(p, { outerMs: 20000 });
  const elapsed = performance.now() - started;
  assert.equal(r.exitCode, 0); assert.match(r.stderr, /SUBSCRIBER_FAILED: hang timeout/);
  // Each observer is held to its own budget (150 + 150 + 2000), so the run ends well inside outerMs;
  // the 1500 ms slack covers registry publication and kill/reap under suite load.
  assert.ok(elapsed < 150 + 150 + 2000 + 1500, `observers took ${Math.round(elapsed)} ms`);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).subscriber, 'after', 'a later observer that fits still runs');
  await noneMarked(marker);
  // A publication that fulfills after its deadline is rejected and no observer runs.
  await writeSubscribers(p, [strip(observer('never', 'record', { file: join(p.stateDir, '..', 'never'), timeoutMs: 100 }))]);
  let now = 0;
  const published = { snapshot: { schema: 2, generation: '00000000-0000-4000-8000-000000000000', revision: 1, agents: {} }, changed: true, reaped: [], diagnostics: [] };
  r = await hook(p, { outerMs: 8000, deps: { clock: () => now, apply: async () => { now = 3000; return published; } } });
  assert.match(r.stderr, /registry: DEADLINE_EXCEEDED: registry publication did not finish before the deadline/);
  assert.match(r.stderr, /SUBSCRIBER_SKIPPED: never skipped after registry failure/);
  assert.ok(await absent(join(p.stateDir, '..', 'never')));
});

test('observers are skipped, not run, after a registry failure', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [strip(observer('o', 'record', { file: join(p.stateDir, '..', 'never') }))]);
  const r = await hook(p, { deps: { apply: async () => { throw relayError('IO_ERROR', 'no storage'); } } });
  assert.equal(r.exitCode, 1); assert.match(r.stderr, /registry: IO_ERROR: no storage\nSUBSCRIBER_SKIPPED: o skipped after registry failure\n/);
  assert.ok(await absent(join(p.stateDir, '..', 'never')));
});

test('Codex SessionEnd publishes inside its one-second default but admits no subscriber; OpenCode events observe only', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, []);
  await applyEvent(normalizeEvent('codex', 'SessionStart', JSON.stringify({ session_id: 'sess', cwd: CWD })), { paths: p, ...local });
  const started = performance.now(), r = await hook(p, { harness: 'codex', nativeEvent: 'SessionEnd', body: JSON.stringify({ session_id: 'sess', cwd: CWD }) });
  assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }); assert.ok(performance.now() - started < 1000);
  assert.equal((await readSnapshot({ paths: p })).agents['codex:sess'], undefined);
  // Codex's 3 s SessionEnd cap leaves room for one observer of up to 50 ms.
  await writeSubscribers(p, [strip(observer('end', 'allow', { kinds: ['session-end'], timeoutMs: 51 }))]);
  assert.match((await hook(p, { harness: 'codex', nativeEvent: 'SessionEnd', outerMs: 3000, body: JSON.stringify({ session_id: 'sess', cwd: CWD }) })).stderr, /^INVALID_CONFIG: subscribers for codex session-end need 801 ms but 800 ms fit inside 3000 ms/);
  const oc = await hook(p, { harness: 'opencode', nativeEvent: 'session.busy', body: JSON.stringify({ session_id: 'opencode:42', cwd: CWD }) });
  assert.deepEqual(oc, { stdout: '', stderr: '', exitCode: 0 });
  assert.equal((await readSnapshot({ paths: p })).agents['opencode:opencode:42'].state, 'working');
});

test('a replaced worker stop still reaches guards and observers; a refusal preserves its row',async t=>{
  for(const deny of [false,true]){
    const p=await tempPaths(t),seen=[];
    const native=(event,fields={})=>normalizeEvent('codex',event,payload({session_id:'old',...fields}));
    await applyEvent(native('SessionStart'),{paths:p,...local});
    await applyEvent(native('SubagentStart',{agent_id:'worker'}),{paths:p,...local});
    await applyEvent(native('SessionStart',{session_id:'next'}),{paths:p,...local});
    const before=await readSnapshot({paths:p}),bytes=await readFile(p.agentsPath,'utf8');
    await writeSubscribers(p,[strip(guard('g','allow',{kinds:['child-stop'],harnesses:['codex']})),strip(observer('o','allow',{kinds:['child-stop']}))]);
    const result=await hook(p,{harness:'codex',nativeEvent:'SubagentStop',body:payload({session_id:'old',agent_id:'worker',stop_hook_active:false}),
      deps:{run:async(_argv,input)=>{const message=JSON.parse(input);seen.push(message);
        return{status:'exited',exitCode:0,stderr:'',stdout:JSON.stringify(deny?{decision:'deny',reason:'continue'}:{decision:'allow'})};}}});
    assert.equal(result.exitCode,deny?2:0);
    assert.deepEqual(seen[0].event.identity,{status:'valid',value:{agentId:'codex:worker',sessionId:'worker',root:'codex:old'}});
    if(deny){assert.equal(seen.length,1);assert.equal(await readFile(p.agentsPath,'utf8'),bytes);}
    else{const after=await readSnapshot({paths:p});assert.equal(after.agents['codex:worker'],undefined);
      assert.deepEqual(seen[1].event.identity,seen[0].event.identity);assert.equal(seen[1].registry.revision,before.revision+1);
      assert.equal(seen[1].registry.status,'ready');assert.deepEqual(after.agents['codex:next'],before.agents['codex:next']);}
  }
});

test('reconcile prunes, then notifies reconcile observers even when nothing changed', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'reconcile.json');
  await writeSubscribers(p, [strip(observer('r', 'record', { kinds: [RECONCILE], file, timeoutMs: 500 })), strip(observer('never', 'record', { kinds: ['session-end'], file: join(p.stateDir, '..', 'never') }))]);
  let { result, diagnostics } = await reconcile({}, { paths: p });
  assert.equal(result.snapshot, null); assert.deepEqual(diagnostics, []);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schema: 2, type: 'reconcile', subscriber: 'r', registry: { status: 'unavailable', code: 'NO_SNAPSHOT' }, reaped: [] });
  await hook(p);
  ({ result } = await reconcile({ outerMs: 8000 }, { paths: p }));
  assert.equal(result.changed, false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).registry, { status: 'ready', generation: result.snapshot.generation, revision: 1 });
  assert.ok(await absent(join(p.stateDir, '..', 'never')));
  await writeSubscribers(p, [strip(observer('r', 'allow', { kinds: [RECONCILE], timeoutMs: 60000 }))]);
  await assert.rejects(reconcile({}, { paths: p }), { code: 'INVALID_CONFIG' });
  await writeSubscribers(p, [], { text: 'nope' });
  await assert.rejects(reconcile({}, { paths: p }), { code: 'INVALID_CONFIG' });
  await writeSubscribers(p, []); // valid again, so the injected slow reap is actually reached
  await assert.rejects(reconcile({ outerMs: 500 }, { paths: p, loadConfig: slow(subscriberConfig([]), 650) }), { code: 'DEADLINE_EXCEEDED' });
  await assert.rejects(reconcile({ outerMs: 500 }, { paths: p, reap: slow(published, 650) }), { code: 'DEADLINE_EXCEEDED' });
  await new Promise((resolve) => setTimeout(resolve, 700));
});

test('reconcile rejects a reap that fulfills after its deadline without notifying observers', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'late-reap.json');
  await writeSubscribers(p, [strip(observer('late', 'record', { kinds: [RECONCILE], file, timeoutMs: 100 }))]);
  let now = 0;
  await assert.rejects(reconcile({ outerMs: 8000 }, { paths: p, clock: () => now, reap: async () => { now = 3000; return published; } }), { code: 'DEADLINE_EXCEEDED' });
  assert.ok(await absent(file));
});

// Characterization, not a fix: relay fails closed on malformed Codex worker input with no
// guard configured, and on root Stop and SubagentStop the refusal is a continuation. Spec:
// docs/adapters.md ("Event mappings").
test('a malformed Codex agent_id refuses even with no guard, and publishes nothing', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, []);
  const codex = (nativeEvent, over) => hook(p, { harness: 'codex', nativeEvent, body: payload(over) });
  let r = await codex('PreToolUse', { agent_id: null });
  assert.equal(r.exitCode, 2); assert.match(r.stdout, /"permissionDecision":"deny".*relay refused: INVALID_INPUT: invalid worker agent_id/);
  r = await codex('SubagentStop', { agent_id: null });
  assert.deepEqual(r, { stdout: '{"decision":"block","reason":"relay refused: INVALID_INPUT: invalid worker agent_id"}\n',
    stderr: 'relay refused: INVALID_INPUT: invalid worker agent_id\n', exitCode: 2 });
  r = await codex('SubagentStop', { agent_id: null, stop_hook_active: true });
  assert.deepEqual([r.exitCode, r.stdout], [0, ''], 'an unusable identity on a validated retry is not blocked again');
  r = await codex('Stop', { agent_id: null });
  assert.deepEqual(r, { stdout: '{"decision":"block","reason":"relay refused: INVALID_INPUT: invalid worker agent_id"}\n',
    stderr: 'relay refused: INVALID_INPUT: invalid worker agent_id\n', exitCode: 2 });
  r = await codex('SubagentStart', {});
  assert.deepEqual(r, { stdout: '', stderr: 'INVALID_INPUT: a subagent event requires agent_id\n', exitCode: 1 });
  assert.equal(await readSnapshot({ paths: p }), null);
});

const stopBody = (list) => JSON.stringify({ session_id: 'sess', cwd: CWD, stop_hook_active: false, background_tasks: list });
test('an unreadable background report publishes and exits 1 without refusing', async t => {
  const p = await tempPaths(t);
  assert.deepEqual(await hook(p, { nativeEvent: 'Stop', body: stopBody('x') }), {
    stdout: '', stderr: 'BACKGROUND_UNREADABLE: background_tasks is not a list of {type, status} entries\n', exitCode: 1,
  });
  const row = (await readSnapshot({ paths: p })).agents['claude-code:sess'];
  assert.equal(row.state, 'done');
  assert.equal(Object.hasOwn(row, 'background'), false);
});
test('a refusing Stop guard still wins over an unreadable report', async t => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [strip(guard('g', 'deny', { kinds: ['turn-end'] }))]);
  const result = await hook(p, { nativeEvent: 'Stop', body: stopBody('x') });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, '{"decision":"block","reason":"denied by fixture"}\n');
  assert.equal(await readSnapshot({ paths: p }), null);
});
test('observers see the counts, or null when unreadable', async t => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'background-observer.json');
  const plain = join(p.stateDir, '..', 'plain-observer.json');
  await writeSubscribers(p, [strip(observer('seen', 'record', { kinds: ['turn-end'], harnesses: ['claude-code'], file, privateFields: [{ nativeEvent: 'Stop', fields: ['backgroundTasks'] }] })),
    strip(observer('plain', 'record', { kinds: ['turn-end'], file: plain }))]);
  const readable = await hook(p, { nativeEvent: 'Stop', body: stopBody([{ id: 'a', type: 'subagent', status: 'running', description: 'PRIVATE_DESCRIPTION' }]) });
  assert.equal(readable.exitCode, 0);
  const text = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(text).event.private.backgroundTasks, { status: 'valid', value: [{ type: 'subagent', status: 'running' }] });
  assert.equal(text.includes('PRIVATE_DESCRIPTION'), false);
  assert.deepEqual(JSON.parse(await readFile(plain, 'utf8')).event.private, {});
  assert.deepEqual((await readSnapshot({ paths: p })).agents['claude-code:sess'].background, { agents: 1, other: 0 });
  const unreadable = await hook(p, { nativeEvent: 'Stop', body: stopBody('x') });
  assert.equal(unreadable.exitCode, 1);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).event.private.backgroundTasks, { status: 'invalid' });
});
test('a readable empty background report still allows without diagnostics', async t => {
  const p = await tempPaths(t);
  assert.deepEqual(await hook(p, { nativeEvent: 'Stop', body: stopBody([]) }), { stdout: '', stderr: '', exitCode: 0 });
});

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
  let r = await hook(p, { harness: 'agy', nativeEvent: 'Stop', body: '{}' });
  assert.equal(r.exitCode, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /INVALID_INPUT/);
  r = await hook(p, { harness: 'agy', nativeEvent: 'SessionStart', body: '{}' });
  assert.equal(r.exitCode, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /INVALID_INPUT/);
  await writeSubscribers(p, [strip(guard('g', 'allow', { harnesses: ['agy'] }))]);
  const broken = { ...p, stateDir: p.subscribersPath, agentsPath: join(p.subscribersPath, 'agents.json'), lockPath: join(p.subscribersPath, 'agents.lock') };
  r = await dispatchHook({ harness: 'agy', nativeEvent: 'PreToolUse', input: Readable.from([body]) }, { paths: broken, applyOptions: local });
  assert.equal(r.exitCode, 0); assert.equal(r.stdout, ''); assert.match(r.stderr, /^registry: IO_ERROR/m);
  await writeSubscribers(p, [strip(guard('g', 'allow'))]);
  r = await dispatchHook({ harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([payload()]) }, { paths: broken, applyOptions: local });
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

const addressedStop = { name: 'addressed', purpose: 'addressed-delivery', role: 'guard', kinds: ['turn-end'],
  harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750 };
const normalStop = (stop_hook_active = false) => JSON.stringify({ session_id: 'sess', cwd: CWD, stop_hook_active });
const guardExit = (reply, patch = {}) => ({
  status: 'exited', exitCode: 0, signal: null, stdout: JSON.stringify(reply), stderr: '', cleanup: 'complete', ...patch,
});

test('addressed Stop projects the supervisor handle only to its guard and skips retries', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const mandatory = guard('required', 'allow', { kinds: ['turn-end'], harnesses: ['claude-code'] });
  await writeSubscribers(p, [strip(mandatory), addressedStop], { searchPath: [p.stateDir, ...TEST_SEARCH_PATH] });
  const inputs = [];
  let supervisorHandle;
  const supervise = async ({ sessionHandle }) => {
    supervisorHandle = sessionHandle;
    return { recording: true, close: async () => ({ cleanup: 'complete' }), runChild: async (_argv, input) => {
      const envelope = JSON.parse(input);
      inputs.push(envelope);
      return guardExit({ decision: 'allow' });
    } };
  };
  const deps = { apply: async () => published, supervise };
  await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps });
  assert.equal(inputs.length, 2);
  assert.ok(supervisorHandle);
  assert.deepEqual(inputs[1].sessionHandle, supervisorHandle);
  assert.ok(Number.isSafeInteger(inputs[1].deliveryDeadline));
  assert.equal(Object.hasOwn(inputs[0], 'sessionHandle'), false);
  assert.equal(Object.hasOwn(inputs[0], 'deliveryDeadline'), false);
  for (const body of [
    normalStop(true), JSON.stringify({ session_id: 'sess', cwd: CWD }),
  ]) {
    inputs.length = 0;
    assert.equal((await hook(p, { nativeEvent: 'Stop', body, deps })).stdout, '');
    assert.deepEqual(inputs.map((e) => e.subscriber), ['required']);
  }
  inputs.length = 0;
  const invalid = await hook(p, { nativeEvent: 'Stop', body: normalStop('invalid'), deps });
  assert.match(JSON.parse(invalid.stdout).reason, /invalid stop flag/);
  assert.deepEqual(inputs, []);
  await hook(p, { nativeEvent: 'StopFailure', body: normalStop(), deps });
  await hook(p, { nativeEvent: 'SessionEnd', body: normalStop(), deps });
  assert.deepEqual(inputs, []);
});

test('addressed Stop failure abstains; every mandatory denial or error keeps its precedence', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const mandatory = (name) => strip(guard(name, 'allow', { kinds: ['turn-end'], harnesses: ['claude-code'] }));
  for (const verdict of ['alone', 'allow', 'deny', 'error']) {
    await writeSubscribers(p, [...(verdict === 'alone' ? [] : [mandatory('first'), mandatory('second')]), addressedStop], { searchPath });
    for (const failure of ['reject', 'invalid', 'timeout', 'exit', 'cleanup', 'supervisor', 'success']) {
      const seen = [];
      const result = await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps: {
        apply: async () => published,
        run: async (_argv, input) => {
          const { subscriber } = JSON.parse(input);
          seen.push(subscriber);
          if (subscriber === 'first' && verdict === 'deny') return guardExit({ decision: 'deny', reason: 'Required reason' });
          if (subscriber === 'first' && verdict === 'error') return guardExit({}, { exitCode: 3 });
          if (subscriber !== 'addressed') return guardExit({ decision: 'allow' });
          if (failure === 'reject') throw relayError('EXECUTABLE_NOT_FOUND', 'fixture cannot launch');
          if (failure === 'invalid') return guardExit(null);
          if (failure === 'timeout') return guardExit({}, { status: 'timeout' });
          if (failure === 'exit') return guardExit({}, { exitCode: 6 });
          if (failure === 'cleanup') return guardExit({}, { cleanup: 'failed' });
          if (failure === 'supervisor') return guardExit({}, { status: 'supervisor-failed' });
          return guardExit({ decision: 'deny', reason: 'Addressed reason' });
        },
      } });
      assert.deepEqual(seen, verdict === 'alone' ? ['addressed'] : ['first', 'second', 'addressed'], `${verdict}/${failure}`);
      if (verdict === 'deny') assert.deepEqual(JSON.parse(result.stdout), { decision: 'block', reason: 'Required reason' });
      else if (verdict === 'error') assert.match(JSON.parse(result.stdout).reason, /guard first exited 3/);
      else if (failure === 'success') assert.deepEqual(JSON.parse(result.stdout), { decision: 'block', reason: 'Addressed reason' });
      else {
        assert.deepEqual([result.exitCode, result.stdout], [0, '']);
        assert.match(result.stderr, /ADDRESSED_DELIVERY_FAILED/);
      }
    }
  }
});

test('addressed Stop uses one socket deadline and an earlier denial leaves the attempt unconfirmed', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  const home = join(p.stateDir, 'home');
  await mkdir(home);
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  // Allow cold Node startup on a busy host. The slow server still receives a bounded query.
  const realStop = { ...addressedStop, timeoutMs: 3000 };
  const deps = { env: { PATH: searchPath.join(':'), HOME: home, USER: 'fixture',
    RELAY_STATE_DIR: p.stateDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    apply: async () => published };
  const stop = () => hook(p, { nativeEvent: 'Stop', body: normalStop(), deps });
  const socketPath = join(p.stateDir, 'serve.sock');

  await writeSubscribers(p, [realStop], { searchPath });
  const absent = await stop();
  assert.deepEqual([absent.exitCode, absent.stdout], [0, '']);
  assert.match(absent.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop UNAVAILABLE/);

  const ops = createProcessOps();
  const recipient = { agentId: 'claude-code:sess', process: ops.handleOf(process.pid) };
  const rows = addressedRegistry(recipient);
  Object.assign(rows[recipient.agentId], { cwd: CWD, repoRoot: null, remote: null, projectKey: CWD, project: 'fixture',
    state: 'working', updatedAt: Date.now() });
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1, agents: rows }), { mode: 0o600 });

  const malformed = net.createServer((conn) => conn.on('data', () => conn.end('null\n')));
  await new Promise((resolve) => malformed.listen(socketPath, resolve));
  try {
    const bad = await stop();
    assert.deepEqual([bad.exitCode, bad.stdout], [0, '']);
    assert.match(bad.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop INVALID_REPLY/);
  } finally { await new Promise((resolve) => malformed.close(resolve)); }

  const connections = new Set();
  let requests = 0;
  const slowServer = net.createServer((conn) => {
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    conn.on('data', () => { requests++; });
  });
  await new Promise((resolve) => slowServer.listen(socketPath, resolve));
  try {
    const started = performance.now();
    const late = await stop();
    assert.ok(performance.now() - started < 7000, 'the late query must not consume the outer budget');
    assert.equal(requests, 1);
    assert.deepEqual([late.exitCode, late.stdout], [0, '']);
    assert.match(late.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop DEADLINE/);
  } finally {
    for (const conn of connections) conn.destroy();
    await new Promise((resolve) => slowServer.close(resolve));
  }

  const { q, sender } = addressedQuestion({ createdAt: Date.now(), to: { kind: 'agent', agentId: 'claude-code:sess' },
    body: { expiresAt: Date.now() + 60_000, items: [{ id: 'msg', header: 'Question', prompt: 'PRIVATE_PROSE', type: 'text',
      options: [], allowOther: false, recommended: null, maxLength: null }] } });
  const { inbox } = await openInbox({ stateDir: p.stateDir, addressedAdmission: true,
    readAgents: async () => addressedRegistry({ ...sender, process: HANDLE }, recipient),
    processOps: { probe: () => ({ status: 'alive' }) } });
  const service = await serveSocket({ inbox, socketPath, processOps: ops, log: () => {} });
  t.after(() => service.close());
  await inbox.addressed.submit(sender, recipient, q);
  const originalProcess = rows[recipient.agentId].process;
  rows[recipient.agentId].process = { ...originalProcess, start: '1' };
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 2, agents: rows }), { mode: 0o600 });
  const mismatched = await stop();
  assert.deepEqual([mismatched.exitCode, mismatched.stdout], [0, '']);
  assert.equal((await inbox.addressed.status(sender, q.id)).entry.route.addressed.attemptedAt, null);
  rows[recipient.agentId].process = originalProcess;
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 3, agents: rows }), { mode: 0o600 });
  const mandatory = strip(guard('required', 'deny', { kinds: ['turn-end'], harnesses: ['claude-code'] }));
  await writeSubscribers(p, [mandatory, realStop], { searchPath });
  const blocked = await stop();
  assert.deepEqual(JSON.parse(blocked.stdout), { decision: 'block', reason: 'denied by fixture' });
  const result = await inbox.addressed.status(sender, q.id);
  assert.equal(result.routeEvidence.disposition, 'delivery attempted, display unconfirmed');
  assert.equal(result.entry.route.addressed.receivedAt, null);
  await writeSubscribers(p, [realStop], { searchPath });
  const delivered = await stop();
  assert.equal(JSON.parse(delivered.stdout).decision, 'block');
  assert.ok(delivered.stdout.includes(q.id));
  assert.ok(delivered.stdout.includes(sender.agentId));
  assert.ok(!delivered.stdout.includes('PRIVATE_PROSE'));
  await inbox.addressed.receive(recipient, q.id, 'r1');
  assert.equal((await stop()).stdout, '');
});

test('a missing optional budget or failed supervisor close cannot override mandatory outcomes', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const required = strip(guard('required', 'deny', { kinds: ['turn-end'], harnesses: ['claude-code'], timeoutMs: 200 }));
  await writeSubscribers(p, [required, addressedStop], { searchPath });
  const calls = [];
  const run = async (_argv, input) => {
    const { subscriber } = JSON.parse(input);
    calls.push(subscriber);
    return guardExit({ decision: 'deny', reason: 'mandatory hold' });
  };
  const tight = await hook(p, { nativeEvent: 'Stop', body: normalStop(), outerMs: 4000, deps: { apply: async () => published, run } });
  assert.deepEqual(calls, ['required']);
  assert.deepEqual(JSON.parse(tight.stdout), { decision: 'block', reason: 'mandatory hold' });

  await writeSubscribers(p, [addressedStop, strip(observer('refresh', 'allow', { kinds: ['turn-end'] }))], { searchPath });
  const after = [];
  let supervisors = 0;
  const supervise = async () => {
    const instance = ++supervisors;
    return { recording: true, close: async () => ({ cleanup: instance === 1 ? 'failed' : 'complete' }),
      runChild: async (_argv, input) => {
        const { subscriber } = JSON.parse(input);
        after.push(subscriber);
        return subscriber === 'addressed' ? guardExit({ decision: 'deny', reason: 'addressed candidate' }) : guardExit({ decision: 'allow' });
      } };
  };
  const closing = await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps: { supervise, apply: async () => { after.push('publication'); return published; } } });
  assert.deepEqual([closing.exitCode, closing.stdout], [0, '']);
  assert.match(closing.stderr, /CONTAINMENT_FAILED/);
  assert.deepEqual(after, ['addressed', 'publication', 'refresh']);
  assert.equal(supervisors, 2);
});
