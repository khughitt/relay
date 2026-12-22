import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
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
import { subscriberConfig, tempPaths, writeSubscribers } from './fixtures/relay-state.js';
import { processMarker, noneMarked, reapMarked } from './fixtures/survivors.js';
import { CWD, argv, guard, observer, strip, payload, local, hook, absent, published } from './fixtures/dispatch.js';

const denyOut = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":';
const slow = (value, ms) => () => new Promise((resolve) => setTimeout(() => resolve(value), ms));

test('no subscribers: the event publishes and the reply is an empty allow', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, []);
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
  await writeSubscribers(p, []);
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
  let r = await dispatchHook({ subscribersPath: p.subscribersPath, harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([payload()]) }, { paths: broken, applyOptions: local });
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
  await writeSubscribers(p, []);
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

test('a request missing its file does not retain the configuration deadline timer', async t => {
  const p = await tempPaths(t);
  const script = `import { dispatchHook } from ${JSON.stringify(new URL('../src/dispatch.js', import.meta.url).href)};
import { Readable } from 'node:stream';
const result = await dispatchHook({ harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from(['{}']) }, { env: { HOME: 'relative' } });
process.exitCode = result.exitCode;`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin', HOME: p.configDir } });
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
});

test('slow configuration loading and publication end at the deadline', async (t) => {
  const p = await tempPaths(t), empty = subscriberConfig([]);
  await writeSubscribers(p, []);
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
      identity: { status: 'valid', value: { agentId: 'claude-code:sess', sessionId: 'sess' } }, facts: { childId: { status: 'missing' } },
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

test('Codex SessionEnd publishes inside its one-second default but admits no subscriber', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, []);
  await applyEvent(normalizeEvent('codex', 'SessionStart', JSON.stringify({ session_id: 'sess', cwd: CWD })), { paths: p, ...local });
  const started = performance.now(), r = await hook(p, { harness: 'codex', nativeEvent: 'SessionEnd', body: JSON.stringify({ session_id: 'sess', cwd: CWD }) });
  assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }); assert.ok(performance.now() - started < 1000);
  assert.equal((await readSnapshot({ paths: p })).agents['codex:sess'], undefined);
  // Codex's 3 s SessionEnd cap leaves room for one observer of up to 50 ms.
  await writeSubscribers(p, [strip(observer('end', 'allow', { kinds: ['session-end'], timeoutMs: 51 }))]);
  assert.match((await hook(p, { harness: 'codex', nativeEvent: 'SessionEnd', outerMs: 3000, body: JSON.stringify({ session_id: 'sess', cwd: CWD }) })).stderr, /^INVALID_CONFIG: subscribers for codex session-end need 801 ms but 800 ms fit inside 3000 ms/);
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
  let { result, diagnostics } = await reconcile({ subscribersPath: p.subscribersPath }, { paths: p });
  assert.equal(result.snapshot, null); assert.deepEqual(diagnostics, []);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schema: 2, type: 'reconcile', subscriber: 'r', registry: { status: 'unavailable', code: 'NO_SNAPSHOT' }, reaped: [] });
  await hook(p);
  ({ result } = await reconcile({ subscribersPath: p.subscribersPath, outerMs: 8000 }, { paths: p }));
  assert.equal(result.changed, false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).registry, { status: 'ready', generation: result.snapshot.generation, revision: 1 });
  assert.ok(await absent(join(p.stateDir, '..', 'never')));
  await writeSubscribers(p, [strip(observer('r', 'allow', { kinds: [RECONCILE], timeoutMs: 60000 }))]);
  await assert.rejects(reconcile({ subscribersPath: p.subscribersPath }, { paths: p }), { code: 'INVALID_CONFIG' });
  await writeSubscribers(p, [], { text: 'nope' });
  await assert.rejects(reconcile({ subscribersPath: p.subscribersPath }, { paths: p }), { code: 'INVALID_CONFIG' });
  await writeSubscribers(p, []); // valid again, so the injected slow reap is actually reached
  await assert.rejects(reconcile({ subscribersPath: p.subscribersPath, outerMs: 500 }, { paths: p, loadConfig: slow(subscriberConfig([]), 650) }), { code: 'DEADLINE_EXCEEDED' });
  await assert.rejects(reconcile({ subscribersPath: p.subscribersPath, outerMs: 500 }, { paths: p, reap: slow(published, 650) }), { code: 'DEADLINE_EXCEEDED' });
  await new Promise((resolve) => setTimeout(resolve, 700));
});

test('reconcile rejects a reap that fulfills after its deadline without notifying observers', async (t) => {
  const p = await tempPaths(t), file = join(p.stateDir, '..', 'late-reap.json');
  await writeSubscribers(p, [strip(observer('late', 'record', { kinds: [RECONCILE], file, timeoutMs: 100 }))]);
  let now = 0;
  await assert.rejects(reconcile({ subscribersPath: p.subscribersPath, outerMs: 8000 }, { paths: p, clock: () => now, reap: async () => { now = 3000; return published; } }), { code: 'DEADLINE_EXCEEDED' });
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
  await writeSubscribers(p, []);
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
  await writeSubscribers(p, []);
  assert.deepEqual(await hook(p, { nativeEvent: 'Stop', body: stopBody([]) }), { stdout: '', stderr: '', exitCode: 0 });
});

test('invalid requests cannot bypass validation through a loader, even on recovery', async t => {
  const p = await tempPaths(t);
  let loads = 0, reaps = 0, runs = 0;
  const deps = { paths: p, loadConfig: async () => { loads++; return subscriberConfig([]); },
    reap: async () => { reaps++; return published; }, run: async () => { runs++; },
    recover: async () => ({ nextCursor: null, incidents: ['fixture recovery'] }) };
  for (const request of [undefined, null, 1, [], {}, Object.create({ subscribersPath: '/file' }),
    { subscribersPath: null }, { subscribersPath: 'relative' }, { subscribersPath: '/bad\0path' }]) {
    await assert.rejects(reconcile(request, deps), { code: 'INVALID_CONFIG', recovery: ['fixture recovery'] });
    const reply = await dispatchHook(request, deps);
    assert.equal(reply.stdout, '');
    assert.equal(reply.exitCode, 1);
    assert.match(reply.stderr, /INVALID_CONFIG/);
  }
  for (const subscribersPath of [undefined, null, 'relative', '/bad\0path']) {
    const reply = await dispatchHook({ harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([]), subscribersPath }, deps);
    assert.equal(reply.exitCode, 2);
    assert.match(reply.stdout, /INVALID_CONFIG/);
  }
  assert.deepEqual({ loads, reaps, runs }, { loads: 0, reaps: 0, runs: 0 });
});

test('both loaders receive only the captured file and injected state owns reap and recovery', async t => {
  const p = await tempPaths(t), ambient = await tempPaths(t);
  const old = process.env.RELAY_STATE_DIR;
  process.env.RELAY_STATE_DIR = ambient.stateDir;
  t.after(() => {
    if (old === undefined) delete process.env.RELAY_STATE_DIR;
    else process.env.RELAY_STATE_DIR = old;
  });
  const dir = join(p.stateDir, 'children'), cursor = join(dir, '.cursor');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(cursor, 'first\n', { mode: 0o600 });
  const loaded = [], reaped = [], recovered = [];
  const deps = {
    env: { HOME: p.stateDir, RELAY_STATE_DIR: p.stateDir }, applyOptions: local,
    loadConfig: async request => { loaded.push(request); return subscriberConfig([]); },
    reap: async ({ paths }) => { reaped.push(paths.stateDir); return published; },
    recover: async options => {
      recovered.push([options.dir, options.cursor]);
      return { nextCursor: 'second', incidents: ['fixture incident'] };
    },
  };
  let reads = 0;
  const request = { get subscribersPath() { reads++; return p.subscribersPath; }, configDir: 'ignored' };
  await assert.rejects(reconcile(null, deps), { code: 'INVALID_CONFIG', recovery: ['fixture incident'] });
  assert.equal(await fs.readFile(cursor, 'utf8'), 'second\n');
  const { diagnostics } = await reconcile(request, deps);
  assert.deepEqual(diagnostics, ['fixture incident']);
  const result = await dispatchHook(Object.assign(request, {
    harness: 'claude-code', nativeEvent: 'PreToolUse', input: Readable.from([payload()]),
  }), deps);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(reads, 2);
  assert.deepEqual(loaded, [{ subscribersPath: p.subscribersPath }, { subscribersPath: p.subscribersPath }]);
  assert.deepEqual(reaped, [p.stateDir]);
  assert.deepEqual(recovered, [[dir, 'first'], [dir, 'second']]);
  assert.ok(await absent(ambient.stateDir));
});

test('only the selected state recovers on file or budget failure and prunes on success', async t => {
  const selected = await tempPaths(t), ambient = await tempPaths(t);
  const before = process.env.RELAY_STATE_DIR;
  process.env.RELAY_STATE_DIR = ambient.stateDir;
  t.after(() => {
    if (before === undefined) delete process.env.RELAY_STATE_DIR;
    else process.env.RELAY_STATE_DIR = before;
  });
  const event = normalizeEvent('codex', 'SessionStart', payload());
  const { snapshot } = await applyEvent(event, { paths: selected, ...local });
  const handle = snapshot.agents['codex:sess'].process;
  handle.start = String(BigInt(handle.start) + 1n);
  const bytes = JSON.stringify(snapshot);
  await fs.mkdir(ambient.stateDir, { mode: 0o700 });
  for (const state of [selected, ambient]) await fs.writeFile(state.agentsPath, bytes, { mode: 0o600 });
  const children = join(selected.stateDir, 'children');
  await fs.mkdir(children, { mode: 0o700 });
  const dirs = [];
  const deps = {
    env: { HOME: selected.stateDir, RELAY_STATE_DIR: selected.stateDir },
    recover: async ({ dir }) => {
      dirs.push(dir);
      return { incidents: ['incident'], nextCursor: String(dirs.length) };
    },
  };
  for (const subscribers of [null, [strip(observer('slow','allow',{ kinds:[RECONCILE], timeoutMs:60000 }))]]) {
    if (subscribers) await writeSubscribers(selected, subscribers);
    await assert.rejects(reconcile(selected, deps), { code: 'INVALID_CONFIG', recovery: ['incident'] });
    assert.equal(await fs.readFile(selected.agentsPath,'utf8'), bytes);
  }
  await writeSubscribers(selected, []);
  const { result } = await reconcile(selected, deps);
  assert.deepEqual(result.reaped, ['codex:sess']);
  await reconcile(selected, { ...deps, paths: selected, env: { RELAY_STATE_DIR: ambient.stateDir } });
  assert.deepEqual(dirs, Array(4).fill(children));
  assert.equal(await fs.readFile(join(children,'.cursor'),'utf8'), '4\n');
  assert.equal(await fs.readFile(ambient.agentsPath,'utf8'), bytes);
  assert.ok(await absent(join(ambient.stateDir,'children')));
});
