import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dispatchHook } from '../src/dispatch.js';
import { failureReply } from '../src/dispatch-failure.js';
import { adapterFor } from '../src/adapters/index.js';
import { readSnapshot } from '../src/bus/transaction.js';
import { launchSupervisor } from '../src/supervisor-launch.js';
import { tempPaths, writeSubscribers } from './fixtures/relay-state.js';
import { CWD, argv, guard, observer, strip, hook, absent, published } from './fixtures/dispatch.js';

const BIG_15 = 'x'.repeat(1536 * 1024);
const BIG_300K = 'c'.repeat(300 * 1024);
const BIG_45 = 'z'.repeat(4500 * 1024);
const standardTool = (tool_name, tool_input) => JSON.stringify({ session_id: 'sess', cwd: CWD, tool_name, tool_input });
const agyTool = (name, args) => JSON.stringify({ conversationId: 'conv-1', workspacePaths: [CWD], toolCall: { name, args } });
const guardExit = (reply, patch = {}) => ({
  status: 'exited', exitCode: 0, signal: null, stdout: JSON.stringify(reply), stderr: '', cleanup: 'complete', ...patch,
});

test('large unneeded sibling field on Bash and agy run_command passes for command and [] guards, refuses for omitted and toolInput guards', async (t) => {
  const p = await tempPaths(t);
  const cases = [
    ['claude-code', standardTool('Bash', { command: 'echo ok', description: BIG_15 })],
    ['codex', standardTool('Bash', { command: 'echo ok', description: BIG_15 })],
    ['agy', agyTool('run_command', { CommandLine: 'echo ok', extra: BIG_15 })],
  ];
  for (const [harness, body] of cases) {
    const allowedModes = [
      [[{ nativeEvent: 'PreToolUse', fields: ['command'] }], { command: { status: 'valid', value: 'echo ok' } }],
      [[], {}],
    ];
    for (const [privateFields, expectedPrivate] of allowedModes) {
      const seen = [];
      await writeSubscribers(p, [strip(guard('g', 'allow', { harnesses: [harness], tools: ['Bash'], privateFields }))]);
      const r = await hook(p, { harness, body, deps: {
        apply: async () => published,
        run: async (_argv, input) => { seen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
      } });
      assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 }, `${harness} ${JSON.stringify(privateFields)}`);
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0].event.private, expectedPrivate);
    }

    for (const privateFields of [undefined, [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }]]) {
      let ran = 0;
      await writeSubscribers(p, [strip(guard('g', 'allow', { harnesses: [harness], tools: ['Bash'], privateFields }))]);
      const r = await hook(p, { harness, body, deps: {
        apply: async () => assert.fail('refusal never publishes'),
        run: async () => { ran++; return guardExit({ decision: 'allow' }); },
      } });
      assert.equal(ran, 0, `${harness} ${JSON.stringify(privateFields)} must not spawn guard`);
      assert.equal(r.exitCode, harness === 'agy' ? 0 : 2);
      assert.match(r.stdout, /relay refused: INVALID_INPUT: guard g requires invalid private field\(s\): toolInput/);
    }
  }
});

test('large Write / agy write_to_file and 65536-node tool_input pass for [] wildcard guards and refuse when omitted or declaring toolInput', async (t) => {
  const p = await tempPaths(t);
  const cases = [
    ['claude-code', 'write-1.5m', standardTool('Write', { file_path: '/tmp/big', content: BIG_15 })],
    ['codex', 'write-1.5m', standardTool('Write', { file_path: '/tmp/big', content: BIG_15 })],
    ['agy', 'write_to_file-1.5m', agyTool('write_to_file', { TargetFile: '/tmp/big', CodeContent: BIG_15 })],
    ['claude-code', '65536-nodes', standardTool('Write', { items: Array.from({ length: 65535 }, () => 0) })],
  ];
  for (const [harness, label, body] of cases) {
    const seen = [];
    await writeSubscribers(p, [strip(guard('wild', 'allow', { harnesses: [harness], tools: null, privateFields: [] }))]);
    const ok = await hook(p, { harness, body, deps: {
      apply: async () => published,
      run: async (_argv, input) => { seen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
    } });
    assert.deepEqual(ok, { stdout: '', stderr: '', exitCode: 0 }, `${harness} ${label} []`);
    assert.deepEqual(seen.map((e) => e.event.private), [{}]);

    for (const privateFields of [undefined, [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }]]) {
      let ran = 0;
      await writeSubscribers(p, [strip(guard('wild', 'allow', { harnesses: [harness], tools: null, privateFields }))]);
      const denied = await hook(p, { harness, body, deps: {
        apply: async () => assert.fail('refusal never publishes'),
        run: async () => { ran++; return guardExit({ decision: 'allow' }); },
      } });
      assert.equal(ran, 0, `${harness} ${label} ${JSON.stringify(privateFields)}`);
      assert.equal(denied.exitCode, harness === 'agy' ? 0 : 2);
      assert.match(denied.stdout, /relay refused: INVALID_INPUT: guard wild requires invalid private field\(s\): toolInput/);
    }
  }
});

test('300 KiB command refuses command guards without spawning, while apply_patch.command passes toolInput-only guards', async (t) => {
  const p = await tempPaths(t);
  const secretCommand = `SECRET_CMD_MARKER_${BIG_300K}`;
  const bashBody = standardTool('Bash', { command: secretCommand });
  await writeSubscribers(p, [strip(guard('cmd-guard', 'allow', {
    tools: ['Bash'], privateFields: [{ nativeEvent: 'PreToolUse', fields: ['command'] }],
  }))]);
  let ran = 0;
  const refused = await hook(p, { body: bashBody, deps: {
    apply: async () => assert.fail('refusal never publishes'),
    run: async () => { ran++; return guardExit({ decision: 'allow' }); },
  } });
  assert.equal(ran, 0);
  assert.equal(refused.exitCode, 2);
  assert.match(refused.stdout, /relay refused: INVALID_INPUT: guard cmd-guard requires invalid private field\(s\): command/);
  assert.equal((refused.stdout + refused.stderr).includes('SECRET_CMD_MARKER'), false, 'payload value never leaks into diagnostics');

  const patchBody = standardTool('apply_patch', { command: secretCommand });
  const seen = [];
  await writeSubscribers(p, [strip(guard('input-guard', 'allow', {
    tools: null, privateFields: [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }],
  }))]);
  const allowed = await hook(p, { body: patchBody, deps: {
    apply: async () => published,
    run: async (_argv, input) => { seen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
  } });
  assert.deepEqual(allowed, { stdout: '', stderr: '', exitCode: 0 });
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0].event.private), ['toolInput']);
  assert.equal(seen[0].event.private.toolInput.status, 'valid');
});

test('declared missing private fields are delivered as missing rather than failing closed', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [strip(guard('cmd', 'allow', {
    tools: null, privateFields: [{ nativeEvent: 'PreToolUse', fields: ['command'] }],
  }))]);
  for (const body of [
    standardTool('Write', { file_path: '/tmp/big', content: BIG_15 }),
    standardTool('Bash', {}),
  ]) {
    const seen = [];
    const r = await hook(p, { body, deps: {
      apply: async () => published,
      run: async (_argv, input) => { seen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
    } });
    assert.deepEqual(r, { stdout: '', stderr: '', exitCode: 0 });
    assert.deepEqual(seen[0].event.private, { command: { status: 'missing' } });
  }
});

test('multi-guard ordering: explicit denial outranks preflight INVALID_INPUT, all failures diagnose, and all-failing preflight spawns no supervisor', async (t) => {
  const p = await tempPaths(t);
  const bigWrite = standardTool('Write', { file_path: '/tmp/big', content: `SECRET_WRITE_${BIG_15}` });
  const noticeRan = join(p.stateDir, '..', 'notice-ran');

  // Guard 1 fails preflight (toolInput), Guard 2 returns explicit deny -> denial wins and Guard 1's INVALID_INPUT stays on stderr.
  await writeSubscribers(p, [
    strip(guard('needs-input', 'allow', { tools: null, privateFields: [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }] })),
    strip(guard('denier', 'deny', { tools: null, privateFields: [] })),
    { name: 'note', role: 'notice', kinds: ['before-tool'], harnesses: ['claude-code'], argv: argv('record', noticeRan), timeoutMs: 1000 },
  ]);
  const executed = [];
  const denied = await hook(p, { body: bigWrite, deps: {
    apply: async () => assert.fail('denial never publishes'),
    run: async (_argv, input) => {
      const env = JSON.parse(input);
      executed.push(env.subscriber);
      return guardExit({ decision: 'deny', reason: 'explicit policy denial' });
    },
  } });
  assert.deepEqual(executed, ['denier']);
  assert.equal(denied.exitCode, 2);
  assert.match(denied.stdout, /"permissionDecisionReason":"explicit policy denial"/);
  assert.match(denied.stderr, /^explicit policy denial$/m);
  assert.match(denied.stderr, /^INVALID_INPUT: guard needs-input requires invalid private field\(s\): toolInput$/m);
  assert.equal((denied.stdout + denied.stderr).includes('SECRET_WRITE'), false);
  assert.ok(await absent(noticeRan));

  // Guard 1 fails preflight (toolInput), Guard 2 fails preflight (omitted -> toolInput) -> zero supervisor spawns, both diagnosed, early-launched supervisor released.
  await writeSubscribers(p, [
    strip(guard('first', 'allow', { tools: null, privateFields: [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }] })),
    strip(guard('second', 'allow', { tools: null })),
  ]);
  let superviseCalls = 0;
  const bothFailed = await hook(p, { body: bigWrite, deps: {
    apply: async () => assert.fail('refusal never publishes'),
    supervise: async () => { superviseCalls++; return { runChild: async () => guardExit({ decision: 'allow' }), close: async () => ({ cleanup: 'complete' }), recording: true }; },
  } });
  assert.equal(superviseCalls, 0, 'supervisor is never started when all guards fail preflight');
  assert.equal(bothFailed.exitCode, 2);
  assert.match(bothFailed.stdout, /relay refused: INVALID_INPUT: guard first requires invalid private field\(s\): toolInput/);
  assert.match(bothFailed.stderr, /^INVALID_INPUT: guard second requires invalid private field\(s\): toolInput$/m);

  // Guard 1 fails preflight (toolInput), Guard 2 returns allow -> fails closed with Guard 1's INVALID_INPUT, Guard 2 still runs, no publication.
  await writeSubscribers(p, [
    strip(guard('needs-input', 'allow', { tools: null, privateFields: [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }] })),
    strip(guard('allower', 'allow', { tools: null, privateFields: [] })),
    { name: 'note', role: 'notice', kinds: ['before-tool'], harnesses: ['claude-code'], argv: argv('record', noticeRan), timeoutMs: 1000 },
  ]);
  const ranAllow = [];
  const failedAllow = await hook(p, { body: bigWrite, deps: {
    apply: async () => assert.fail('refusal never publishes'),
    run: async (_argv, input) => { ranAllow.push(JSON.parse(input).subscriber); return guardExit({ decision: 'allow' }); },
  } });
  assert.deepEqual(ranAllow, ['allower']);
  assert.equal(failedAllow.exitCode, 2);
  assert.match(failedAllow.stdout, /relay refused: INVALID_INPUT: guard needs-input requires invalid private field\(s\): toolInput/);
  assert.ok(await absent(noticeRan));

  // Verify an early-launched supervisor is released unused when all guards fail preflight.
  await writeSubscribers(p, [
    strip(guard('first', 'allow', { tools: null, privateFields: [{ nativeEvent: 'PreToolUse', fields: ['toolInput'] }] })),
    strip(guard('second', 'allow', { tools: null })),
  ]);
  const launched = launchSupervisor({ deadlineMs: 60000 });
  const released = await hook(p, { body: bigWrite, deps: { launched, apply: async () => assert.fail('refusal never publishes') } });
  assert.equal(released.exitCode, 2);
  assert.ok(launched.exitCode !== null || launched.signalCode !== null, 'early-launched supervisor exited cleanly');
});

test('Claude Code and Codex UserPromptSubmit: oversized prompt refuses prompt guard, passes [] guard', async (t) => {
  const p = await tempPaths(t);
  const bigPrompt = JSON.stringify({ session_id: 'sess', cwd: CWD, prompt: `SECRET_PROMPT_${BIG_15}` });
  for (const harness of ['claude-code', 'codex']) {
    let ran = 0;
    await writeSubscribers(p, [strip(guard('prompt-guard', 'allow', {
      kinds: ['prompt'], harnesses: [harness], tools: null,
      privateFields: [{ nativeEvent: 'UserPromptSubmit', fields: ['prompt'] }],
    }))]);
    const refused = await hook(p, { harness, nativeEvent: 'UserPromptSubmit', body: bigPrompt, deps: {
      apply: async () => assert.fail('refusal never publishes'),
      run: async () => { ran++; return guardExit({ decision: 'allow' }); },
    } });
    assert.equal(ran, 0, `${harness} must not spawn prompt guard`);
    assert.equal(refused.exitCode, 2);
    assert.match(refused.stdout, /relay refused: INVALID_INPUT: guard prompt-guard requires invalid private field\(s\): prompt/);
    assert.equal((refused.stdout + refused.stderr).includes('SECRET_PROMPT'), false);

    const seen = [];
    await writeSubscribers(p, [strip(guard('empty-guard', 'allow', {
      kinds: ['prompt'], harnesses: [harness], tools: null, privateFields: [],
    }))]);
    const allowed = await hook(p, { harness, nativeEvent: 'UserPromptSubmit', body: bigPrompt, deps: {
      apply: async () => published,
      run: async (_argv, input) => { seen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
    } });
    assert.deepEqual(allowed, { stdout: '', stderr: '', exitCode: 0 });
    assert.deepEqual(seen[0].event.private, {});

    // Omitting privateFields on UserPromptSubmit keeps existing behavior: guard runs with prompt: invalid.
    const omittedSeen = [];
    await writeSubscribers(p, [strip(guard('omitted-guard', 'allow', {
      kinds: ['prompt'], harnesses: [harness], tools: null,
    }))]);
    const omitted = await hook(p, { harness, nativeEvent: 'UserPromptSubmit', body: bigPrompt, deps: {
      apply: async () => published,
      run: async (_argv, input) => { omittedSeen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
    } });
    assert.deepEqual(omitted, { stdout: '', stderr: '', exitCode: 0 });
    assert.deepEqual(omittedSeen[0].event.private, { prompt: { status: 'invalid' } });
  }
});

test('Stop guards receive explicit invalid backgroundTasks and sessionCrons without relay short-circuiting', async (t) => {
  const p = await tempPaths(t);
  await writeSubscribers(p, [strip(guard('claims', 'allow', {
    kinds: ['turn-end'], harnesses: ['claude-code'], tools: null,
    privateFields: [{ nativeEvent: 'Stop', fields: ['backgroundTasks', 'sessionCrons'] }],
  }))]);
  const seen = [];
  const body = JSON.stringify({ session_id: 'sess', cwd: CWD, stop_hook_active: true, background_tasks: 'invalid', session_crons: 'invalid' });
  const r = await hook(p, { harness: 'claude-code', nativeEvent: 'Stop', body, deps: {
    apply: async () => published,
    run: async (_argv, input) => { seen.push(JSON.parse(input)); return guardExit({ decision: 'allow' }); },
  } });
  assert.equal(seen.length, 1, 'Stop guard still runs to evaluate its own exemptions');
  assert.deepEqual(seen[0].event.private, { backgroundTasks: { status: 'invalid' }, sessionCrons: { status: 'invalid' } });
  assert.equal(r.stdout, '');
  assert.equal(r.exitCode, 1, 'unreadable background report keeps its diagnostic exit');
  assert.match(r.stderr, /BACKGROUND_UNREADABLE/);
});

test('privacy: raw stderr and malformed stdout stay suppressed for guards declaring privateFields: []', async (t) => {
  const p = await tempPaths(t);
  const body = standardTool('Bash', { command: 'PRIVATE_CMD_SECRET' });
  await writeSubscribers(p, [strip(guard('echo', 'echo-private', { tools: null, privateFields: [] }))]);
  const r = await hook(p, { body, deps: { apply: async () => assert.fail('refusal never publishes') } });
  assert.equal(r.exitCode, 2);
  assert.equal((r.stdout + r.stderr).includes('ECHO '), false, 'guard stderr is never forwarded even with privateFields: []');
  assert.equal((r.stdout + r.stderr).includes('not json'), false, 'malformed guard stdout is never forwarded');
  assert.equal((r.stdout + r.stderr).includes('PRIVATE_CMD_SECRET'), false);
});

test('guardless INPUT_TOO_LARGE returns uniform exit 0 continuation with stderr diagnostic and no side effects', async (t) => {
  const p = await tempPaths(t);
  const noticeFile = join(p.stateDir, '..', 'notice-ran');
  const obsFile = join(p.stateDir, '..', 'obs-ran');
  const routes = [
    ['claude-code', 'PreToolUse'],
    ['codex', 'PreToolUse'],
    ['agy', 'PreToolUse'],
    ['claude-code', 'UserPromptSubmit'],
    ['codex', 'UserPromptSubmit'],
    ['claude-code', 'Stop'],
    ['codex', 'Stop'],
    ['codex', 'SubagentStop'],
  ];

  // Absent default subscriber file loads as empty valid config -> guardless INPUT_TOO_LARGE exits 0.
  for (const [harness, nativeEvent] of routes) {
    let applied = 0;
    const r = await hook(p, { harness, nativeEvent, body: BIG_45, deps: {
      apply: async () => { applied++; return published; },
      run: async () => assert.fail('no subscriber runs on INPUT_TOO_LARGE'),
    } });
    assert.deepEqual(r, { stdout: '', stderr: 'INPUT_TOO_LARGE: native input exceeds byte limit\n', exitCode: 0 }, `absent default: ${harness} ${nativeEvent}`);
    assert.equal(applied, 0);
  }

  // Validated config with observers and notices (zero guards) -> uniform exit 0, no notice/observer/registry mutation.
  await writeSubscribers(p, [
    strip(observer('obs', 'record', { kinds: ['before-tool', 'prompt', 'turn-end', 'child-stop'], file: obsFile })),
    { name: 'note', role: 'notice', kinds: ['before-tool', 'prompt'], harnesses: ['claude-code', 'codex'], argv: argv('record', noticeFile), timeoutMs: 1000 },
  ]);
  for (const [harness, nativeEvent] of routes) {
    let applied = 0;
    const r = await hook(p, { harness, nativeEvent, body: BIG_45, deps: {
      apply: async () => { applied++; return published; },
      supervise: async () => assert.fail('no supervisor runs on INPUT_TOO_LARGE'),
    } });
    assert.deepEqual(r, { stdout: '', stderr: 'INPUT_TOO_LARGE: native input exceeds byte limit\n', exitCode: 0 }, `observer-only: ${harness} ${nativeEvent}`);
    assert.equal(applied, 0);
  }
  assert.ok(await absent(noticeFile));
  assert.ok(await absent(obsFile));
  assert.equal(await readSnapshot({ paths: p }), null);
});

test('INPUT_TOO_LARGE still fails closed when any guard is configured (even Bash-only on a Write) or config/budget fails', async (t) => {
  const p = await tempPaths(t);
  const bigWrite = JSON.stringify({ session_id: 'sess', cwd: CWD, tool_name: 'Write', tool_input: { file_path: '/tmp/huge', content: BIG_45 } });

  // Bash-only guard on PreToolUse -> >4 MiB Write still refuses across Claude Code, Codex, and agy.
  for (const harness of ['claude-code', 'codex', 'agy']) {
    await writeSubscribers(p, [strip(guard('bash-only', 'allow', { harnesses: [harness], tools: ['Bash'], privateFields: [] }))]);
    const r = await hook(p, { harness, nativeEvent: 'PreToolUse', body: bigWrite });
    assert.equal(r.exitCode, harness === 'agy' ? 0 : 2, harness);
    assert.match(r.stdout, /relay refused: INPUT_TOO_LARGE/, harness);
  }

  // Stop guard on Claude Code and Codex -> >4 MiB Stop refuses on first attempt.
  for (const [harness, nativeEvent, kind] of [['claude-code', 'Stop', 'turn-end'], ['codex', 'Stop', 'turn-end'], ['codex', 'SubagentStop', 'child-stop']]) {
    await writeSubscribers(p, [strip(guard('stop-guard', 'allow', { harnesses: [harness], kinds: [kind], tools: null }))]);
    const r = await hook(p, { harness, nativeEvent, body: BIG_45 });
    assert.equal(r.exitCode, 2, `${harness} ${nativeEvent}`);
    assert.match(r.stdout, /^\{"decision":"block","reason":"relay refused: INPUT_TOO_LARGE/, `${harness} ${nativeEvent}`);
  }

  // Invalid config fails closed with INVALID_CONFIG even on >4 MiB input.
  await writeSubscribers(p, [], { text: '{ broken' });
  const corrupt = await hook(p, { body: bigWrite });
  assert.equal(corrupt.exitCode, 2);
  assert.match(corrupt.stdout, /relay refused: INVALID_CONFIG/);

  // Explicitly named missing --subscribers FILE fails closed with INVALID_CONFIG on >4 MiB input.
  const missing = await tempPaths(t);
  const missingExplicit = await hook(missing, { subscribersPath: missing.subscribersPath, body: bigWrite });
  assert.equal(missingExplicit.exitCode, 2);
  assert.match(missingExplicit.stdout, /relay refused: INVALID_CONFIG: subscriber config .* does not exist/);

  // Over-budget config (even with zero guards!) fails closed with INVALID_CONFIG on >4 MiB input.
  await writeSubscribers(p, [strip(observer('huge-obs', 'allow', { kinds: ['before-tool'], timeoutMs: 5000 }))]);
  const overBudget = await hook(p, { outerMs: 1000, body: bigWrite });
  assert.equal(overBudget.exitCode, 2);
  assert.match(overBudget.stdout, /relay refused: INVALID_CONFIG/);

  // Non-INPUT_TOO_LARGE errors (INVALID_INPUT, INPUT_TIMEOUT) still fail closed even with zero guards.
  await writeSubscribers(p, []);
  const invalidJson = await hook(p, { body: 'not json' });
  assert.equal(invalidJson.exitCode, 2);
  assert.match(invalidJson.stdout, /relay refused: INVALID_INPUT/);
  const timedOut = await dispatchHook({
    harness: 'claude-code', nativeEvent: 'PreToolUse', input: new Readable({ read() {} }), outerMs: 500,
  }, { paths: p, applyOptions: { resolveSessionPid: () => process.pid, gitContext: async () => ({ remote: null, repoRoot: null }) } });
  assert.equal(timedOut.exitCode, 2);
  assert.match(timedOut.stdout, /relay refused: INPUT_TIMEOUT/);
});

test('failureReply only emits guardless nonblocking continuation for INPUT_TOO_LARGE', () => {
  const claude = adapterFor('claude-code');
  const bigErr = Object.assign(new Error('native input exceeds byte limit'), { code: 'INPUT_TOO_LARGE' });
  const badErr = Object.assign(new Error('bad json'), { code: 'INVALID_INPUT' });
  assert.deepEqual(failureReply({ adapter: claude, harness: 'claude-code', nativeEvent: 'PreToolUse', error: bigErr, guardlessInputTooLarge: true, diagnostics: [] }),
    { stdout: '', stderr: 'INPUT_TOO_LARGE: native input exceeds byte limit\n', exitCode: 0 });
  assert.equal(failureReply({ adapter: claude, harness: 'claude-code', nativeEvent: 'PreToolUse', error: bigErr, guardlessInputTooLarge: false, diagnostics: [] }).exitCode, 2);
  assert.equal(failureReply({ adapter: claude, harness: 'claude-code', nativeEvent: 'PreToolUse', error: badErr, guardlessInputTooLarge: true, diagnostics: [] }).exitCode, 2);
});
