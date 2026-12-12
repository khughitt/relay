import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { questionMessage, noticeMessage } from '../fixtures/interaction.js';
import { tempState } from '../fixtures/relay-state.js';
import { runCli, serveCli, askCli, entryForCli, preInput } from '../fixtures/cli-interaction.js';

test('serve, presence, answer and confirmation through the real CLI', { timeout: 30000 }, async (t) => {
  const p = await tempState(t), service = await serveCli(t, p);
  assert.equal(runCli(p, ['presence']).stdout, 'here\n');
  const away = runCli(p, ['--json', 'presence', 'away']);
  assert.equal(away.status, 0, away.stderr);
  assert.equal(JSON.parse(away.stdout).presence.mode, 'away');
  const hook = askCli(t, p), entry = await entryForCli(p);
  const answer = runCli(p, ['inbox', 'answer', entry.id, 'q1=o2']);
  assert.equal(answer.status, 0, answer.stderr);
  assert.match(answer.stdout, /answer saved/);
  const line = await hook.next((m) => m.hookSpecificOutput);
  assert.deepEqual(line.hookSpecificOutput.updatedInput.answers, { 'Which?': 'B' });
  assert.equal((await hook.exited).code, 0);
  assert.equal(hook.stderr(), '');
  const show = runCli(p, ['inbox', 'show', entry.id, '--json']);
  assert.equal(show.status, 0, show.stderr);
  assert.equal(JSON.parse(show.stdout).entry.state, 'handed');
  assert.match(runCli(p, ['inbox', 'show', entry.id]).stdout, /handed to the agent/);
  const payload = JSON.parse(preInput());
  const post = runCli(p, ['ask', '--harness', 'claude-code', 'PostToolUse'], JSON.stringify({ ...payload,
    hook_event_name: 'PostToolUse', tool_response: { questions: payload.tool_input.questions, answers: { 'Which?': 'B' } } }));
  assert.deepEqual([post.status, post.stdout, post.stderr], [0, '', '']);
  const consumed = JSON.parse(runCli(p, ['--json', 'inbox', 'show', entry.id]).stdout).entry;
  assert.equal(consumed.state, 'consumed');
  assert.match(runCli(p, ['inbox', 'show', entry.id]).stdout, /the agent received it/);
  const changes = JSON.parse(runCli(p, ['inbox', 'list', '--since', '0', '--json']).stdout);
  assert.ok(changes.entries.some((e) => e.id === entry.id));
  const current = runCli(p, ['inbox', 'list', '--json', '--since', String(changes.seq)]);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(current.stdout).entries, []);
  service.child.kill('SIGTERM');
  assert.equal((await service.exited).code, 0);
  const down = runCli(p, ['--json', 'presence']);
  assert.equal(down.status, 1);
  assert.match(JSON.parse(down.stderr).error.detail, /^SERVE_UNAVAILABLE/);
});

test('defer releases a handback question, decline answers, and withdraw denies', { timeout: 30000 }, async (t) => {
  const p = await tempState(t); await serveCli(t, p);
  assert.equal(runCli(p, ['presence', 'away']).status, 0);
  const released = askCli(t, p, ['--handback'], 'toolu_release'), releaseEntry = await entryForCli(p, 'toolu_release');
  assert.equal(runCli(p, ['inbox', 'defer', releaseEntry.id]).status, 0);
  assert.deepEqual(await released.exited, { code: 0, signal: null });
  assert.equal(JSON.parse(runCli(p, ['--json', 'inbox', 'show', releaseEntry.id]).stdout).entry.state, 'released');
  const declined = askCli(t, p, [], 'toolu_decline'), declineEntry = await entryForCli(p, 'toolu_decline');
  const result = runCli(p, ['inbox', 'answer', '--decline', declineEntry.id, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).entry.answer.body.outcome, 'declined');
  assert.match((await declined.next((m) => m.hookSpecificOutput)).hookSpecificOutput.additionalContext, /chose not to answer/);
  assert.equal((await declined.exited).code, 0);
  const withdrawn = askCli(t, p, [], 'toolu_withdraw'), withdrawEntry = await entryForCli(p, 'toolu_withdraw');
  assert.equal(runCli(p, ['inbox', 'withdraw', withdrawEntry.id]).status, 0);
  assert.equal((await withdrawn.next((m) => m.hookSpecificOutput)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await withdrawn.exited).code, 0);
});

test('SIGINT stops the service and a second service is refused', { timeout: 15000 }, async (t) => {
  const p = await tempState(t), service = await serveCli(t, p);
  const second = runCli(p, ['--json', 'serve']);
  assert.equal(second.status, 1, second.stderr);
  assert.match(JSON.parse(second.stderr).error.detail, /^SERVE_RUNNING/);
  service.child.kill('SIGINT');
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.equal(runCli(p, ['presence']).status, 1);
});

test('new command usage errors fail before connecting to a service', async (t) => {
  const p = await tempState(t);
  const cases = [
    ['inbox'], ['inbox', 'bogus'], ['inbox', 'bogus', '--help'], ['inbox', 'list', 'extra'], ['inbox', 'show'],
    ['inbox', 'show', 'id', 'extra'], ['inbox', 'defer', 'id', 'extra'], ['inbox', 'withdraw', 'id', 'extra'],
    ['inbox', 'answer'], ['inbox', 'answer', 'id', 'q1=o1', '--decline'], ['inbox', 'answer', 'id', '--decline', '--decline'],
    ['inbox', 'list', '--since'], ['inbox', 'list', '--since', '-1'], ['inbox', 'list', '--since', '1.5'],
    ['inbox', 'list', '--since', '9007199254740992'], ['inbox', 'list', '--since', '1e3'],
    ['inbox', 'list', '--since', '1', '--since', '2'], ['inbox', 'list', '--decline'], ['inbox', 'show', 'id', '--since', '0'],
    ['inbox', 'answer', 'id', '--bogus'], ['inbox', 'show', '-x'], ['serve', 'extra'], ['serve', '--bogus'],
    ['presence', 'gone'], ['presence', 'here', 'away'], ['presence', '--bogus'],
    ['ask'], ['ask', 'PreToolUse', '--harness', 'claude-code'], ['ask', '--harness', 'claude-code'],
    ['ask', '--harness', 'claude-code', 'Stop'], ['ask', '--harness', 'codex', 'PreToolUse'], ['ask', '--harness', 'opencode', 'PostToolUse'],
    ['ask', '--harness', 'invalid', 'PreToolUse'], ['ask', '--harness', 'claude-code', 'PreToolUse', '--handback'],
    ['ask', '--harness', 'claude-code', '--handback', '--handback', 'PreToolUse'],
    ['ask', '--harness', 'claude-code', '--bogus', 'PreToolUse'], ['ask', '--harness', 'claude-code', 'PreToolUse', 'PostToolUse'],
  ];
  for (const args of cases) {
    const r = runCli(p, args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, /^relay: /, args.join(' '));
  }
  assert.match(runCli(p, ['inbox']).stderr, /list, ask, take, show, answer, defer, withdraw/);
  assert.match(runCli(p, ['ask', '--harness', 'codex', 'PreToolUse']).stderr, /the ask route exists only for claude-code/);
  assert.match(runCli(p, ['ask', '--harness', 'invalid', 'PreToolUse']).stderr,
    /--harness must be one of claude-code, codex, opencode, got "invalid"/);
});

test('ask preserves hook passthrough on missing service and malformed input', async (t) => {
  const p = await tempState(t);
  const down = runCli(p, ['ask', '--harness', 'claude-code', 'PreToolUse'], preInput());
  assert.deepEqual([down.status, down.stdout], [0, '']);
  assert.match(down.stderr, /SERVE_UNAVAILABLE/);
  const bad = runCli(p, ['ask', '--harness', 'claude-code', 'PreToolUse'], '{');
  assert.deepEqual([bad.status, bad.stdout], [0, '']);
  assert.match(bad.stderr, /INVALID_INPUT/);
});

test('ask configuration failures pass through while invalid argv still exits 2', async (t) => {
  const p = await tempState(t), env = { RELAY_STATE_DIR: 'relative-path' };
  for (const flags of [[], ['--json']]) {
    const r = runCli(p, [...flags, 'ask', '--harness', 'claude-code', 'PreToolUse'], preInput(), env);
    assert.deepEqual([r.status, r.stdout], [0, '']);
    assert.match(r.stderr, /^relay ask: INVALID_INPUT: expected absolute directory\n$/);
  }
  const invalid = runCli(p, ['ask', '--harness', 'claude-code', 'Stop'], preInput(), env);
  assert.equal(invalid.status, 2, invalid.stderr);
});

test('CLI subprocess fixtures isolate parent secrets and own their home', async (t) => {
  const { cliEnv } = await import('../fixtures/cli-interaction.js');
  const { spawnSync } = await import('node:child_process');
  const { spawnLines } = await import('../fixtures/spawn-lines.js');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const p = await tempState(t);
  process.env.RELAY_TEST_PARENT_SECRET = 'synthetic-parent-only';
  t.after(() => { delete process.env.RELAY_TEST_PARENT_SECRET; });
  const code = 'console.log(JSON.stringify({secret: process.env.RELAY_TEST_PARENT_SECRET ?? null, home: process.env.HOME}))';
  const direct = spawnSync(process.execPath, ['-e', code], { env: cliEnv(p), encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(JSON.parse(direct.stdout), { secret: null, home: join(p.stateDir, 'home') });
  const fixture = join(p.stateDir, 'environment.mjs'); await writeFile(fixture, code);
  const child = spawnLines(t, fixture), row = await child.next(() => true);
  assert.equal(row.secret, null); assert.ok(row.home); assert.notEqual(row.home, process.env.HOME);
  await child.exited;
});

async function questionFile(p, patch = {}) {
  const now = Date.now(), q = questionMessage({ createdAt: now, ...patch,
    body: { native: null, expiresAt: now + 604800000, ...(patch.body ?? {}) } });
  const file = join(p.stateDir, `${q.id}.json`); await writeFile(file, JSON.stringify(q));
  return { q, file };
}
test('detached CLI ask survives its process and take is idempotent', async (t) => {
  const p = await tempState(t); await serveCli(t, p);
  for (const mode of ['here', 'away']) {
    runCli(p, ['presence', mode]); const { q, file } = await questionFile(p);
    const ask = runCli(p, ['inbox', 'ask', '--file', file, '--json']);
    assert.equal(ask.status, 0, ask.stderr);
    assert.equal(JSON.parse(ask.stdout).entry.state, 'pending');
    assert.equal(JSON.parse(runCli(p, ['inbox', 'show', q.id, '--json']).stdout).entry.state, 'pending');
    const answered = runCli(p, ['inbox', 'answer', q.id, 'q1=o2', '--surface', 'terminal', '--json']);
    assert.equal(answered.status, 0, answered.stderr);
    assert.equal(JSON.parse(answered.stdout).entry.answer.body.surface, 'terminal');
    const first = runCli(p, ['inbox', 'take', q.id, '--json']), again = runCli(p, ['--json', 'inbox', 'take', q.id]);
    assert.equal(first.status, 0, first.stderr); assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(first.stdout).entry.state, 'consumed');
    assert.deepEqual(JSON.parse(first.stdout), JSON.parse(again.stdout));
    assert.match(runCli(p, ['inbox', 'take', q.id]).stdout, /the agent received it/);
  }
});
test('detached CLI surfaces, decline and withdrawal preserve sender direction', async (t) => {
  const p = await tempState(t); await serveCli(t, p);
  for (const decline of [false, true]) {
    const { q, file } = await questionFile(p); assert.equal(runCli(p, ['inbox', 'ask', '--file', file]).status, 0);
    const args = decline ? ['--decline', '--surface', 'terminal'] : ['q1=o1'];
    const r = runCli(p, ['inbox', 'answer', q.id, ...args, '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).entry.answer.body.surface, decline ? 'terminal' : 'cli');
    assert.equal(JSON.parse(r.stdout).entry.answer.body.outcome, decline ? 'declined' : 'answered');
  }
  for (const reason of ['user', 'asker']) {
    const { q, file } = await questionFile(p); runCli(p, ['inbox', 'ask', '--file', file]);
    const r = runCli(p, ['inbox', 'withdraw', q.id, ...(reason === 'asker' ? ['--reason', 'asker'] : []), '--json']);
    assert.equal(r.status, 0, r.stderr);
    const e = JSON.parse(r.stdout).entry, withdrawal = e.messages.at(-1).message;
    assert.equal(e.withdrawal.reason, reason);
    assert.deepEqual([withdrawal.from, withdrawal.to], reason === 'asker' ? [q.from, { kind: 'user' }] : [{ kind: 'user' }, q.from]);
    const take = runCli(p, ['inbox', 'take', q.id, '--json']);
    assert.equal(take.status, 1); assert.match(JSON.parse(take.stderr).error.detail, /^WITHDRAWN:/);
  }
});
test('ask-file local validation and service validation stay distinct', async (t) => {
  const p = await tempState(t), file = join(p.stateDir, 'question.json');
  const check = (code) => {
    const r = runCli(p, ['inbox', 'ask', '--file', file, '--json']);
    assert.equal(r.status, 1, r.stderr); assert.equal(r.stdout, '');
    const error = JSON.parse(r.stderr).error;
    assert.equal(error.kind, 'inbox-ask_failed'); assert.ok(error.detail.startsWith(`${code}:`), error.detail);
    return error;
  };
  const missing = check('ENOENT'); assert.ok(missing.detail.includes(file));
  assert.equal(missing.detail.split('ENOENT').length, 2);
  for (const input of ['{', JSON.stringify(noticeMessage()), JSON.stringify({})]) { await writeFile(file, input); check('INVALID_MESSAGE'); }
  const now = Date.now(), native = questionMessage({ createdAt: now });
  await writeFile(file, JSON.stringify(native)); check('UNSUPPORTED_ROUTE');
  const { q } = await questionFile(p);
  for (const extra of [{ typo: 'extra' }, { body: { ...q.body, expireAt: q.body.expiresAt } }, { from: { ...q.from, typo: 'extra' } }]) {
    await writeFile(file, JSON.stringify({ ...q, ...extra })); check('INVALID_MESSAGE');
  }
  const wrongParties = [{ ...q, from: { kind: 'user' } }, { ...q, to: q.from }];
  for (const message of wrongParties) { await writeFile(file, JSON.stringify(message)); check('SERVE_UNAVAILABLE'); }
  await serveCli(t, p);
  for (const message of wrongParties) { await writeFile(file, JSON.stringify(message)); check('INVALID_MESSAGE'); }
  assert.deepEqual(JSON.parse(runCli(p, ['inbox', 'list', '--json']).stdout).entries, []);
});
test('detached command usage fails before connecting', async (t) => {
  const p = await tempState(t);
  for (const args of [
    ['inbox', 'ask'], ['inbox', 'ask', '--file'], ['inbox', 'ask', '--file', 'a', '--file', 'b'],
    ['inbox', 'ask', 'id', '--file', 'a'], ['inbox', 'take'], ['inbox', 'take', 'id', 'extra'],
    ['inbox', 'answer', 'id', '--surface', 'phone'], ['inbox', 'answer', 'id', '--surface', 'desktop'],
    ['inbox', 'answer', 'id', '--surface', 'unknown'], ['inbox', 'answer', 'id', '--surface'],
    ['inbox', 'answer', 'id', '--surface', 'cli', '--surface', 'terminal'],
    ['inbox', 'withdraw', 'id', '--reason', 'asker-gone'], ['inbox', 'withdraw', 'id', '--reason'],
    ['inbox', 'withdraw', 'id', '--reason', 'asker', '--reason', 'user'],
    ['inbox', 'answer', 'id', 'q1=o1', '--decline'],
  ]) {
    const r = runCli(p, args); assert.equal(r.status, 2, `${args}: ${r.stderr}`); assert.equal(r.stdout, '');
  }
  assert.match(runCli(p, ['inbox']).stderr, /ask.*take/);
});

test('addressed CLI derives both parties, and recovery refuses session hints', { timeout: 30000 }, async (t) => {
  const { main } = await import('../../bin/relay.js');
  const { createProcessOps } = await import('../../src/index.js');
  const { randomUUID } = await import('node:crypto');
  const { Readable, Writable } = await import('node:stream');
  const { addressedQuestion, addressedAnswer, addressedRegistry } = await import('../fixtures/interaction.js');
  const p = await tempState(t), service = await serveCli(t, p, { RELAY_ADDRESSED_ADMISSION: '1' });
  const ops = createProcessOps(), now = Date.now();
  const { q, sender, recipient } = addressedQuestion({ createdAt: now, body: { expiresAt: now + 60_000 } });
  const rows = addressedRegistry(
    { ...sender, process: ops.handleOf(process.pid) },
    { ...recipient, process: ops.handleOf(service.child.pid) },
  );
  for (const row of Object.values(rows)) Object.assign(row, {
    cwd: '/w', repoRoot: null, remote: null, projectKey: '/w', project: 'w', state: 'working', updatedAt: now,
  });
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1, agents: rows }), { mode: 0o600 });
  const run = async (who, args, input = '', format = '--json') => {
    let stdout = '', stderr = '';
    const sink = (write) => new Writable({ write(buf, _enc, done) { write(String(buf)); done(); } });
    const code = await main(['addressed', ...args, format], {
      env: { HOME: p.stateDir, RELAY_STATE_DIR: p.stateDir },
      whoami: async () => who, stdin: Readable.from([input]), stdout: sink((s) => { stdout += s; }), stderr: sink((s) => { stderr += s; }),
    });
    return { code, stdout, stderr };
  };
  const agent = (member) => ({ status: 'resolved', agent: rows[member.agentId] });
  const start = await run(agent(sender), ['submit', '--file', '-'], JSON.stringify(q));
  assert.equal(start.code, 0, start.stderr);
  assert.equal(JSON.parse(start.stdout).entry.question.to.agentId, recipient.agentId);
  assert.equal((await run(agent(recipient), ['get', q.id])).code, 0);
  assert.equal((await run(agent(recipient), ['receive', q.id, '--revision', 'r1'])).code, 0);
  assert.equal((await run(agent(recipient), ['answer', '--file', '-'], JSON.stringify(addressedAnswer(q)))).code, 0);
  const refused = await run(agent(sender), ['withdraw', q.id]);
  assert.equal(refused.code, 1);
  const conflict = JSON.parse(refused.stderr).error;
  assert.match(conflict.detail, /^ANSWERED:/);
  assert.equal(conflict.entry?.id, q.id);
  const prettyConflict = await run(agent(sender), ['withdraw', q.id], '', '--pretty');
  assert.match(prettyConflict.stderr, /Winning answer from cli saved at /);
  assert.equal((await run(agent(sender), ['recover', 'take', q.id])).code, 1);
  assert.equal((await run({ status: 'outside', nativeSession: true }, ['recover', 'take', q.id])).code, 1);
  const taken = await run({ status: 'outside', nativeSession: false }, ['recover', 'take', q.id]);
  assert.equal(taken.code, 0, taken.stderr);
  const result = JSON.parse(taken.stdout);
  assert.deepEqual(result.entry.route.addressed.consumedBy, { kind: 'user' });
  assert.deepEqual(result.entry.answer.to, q.from);
  assert.deepEqual(result.entry.answer.from, q.to);
});

test('addressed watch reports a dropped connection with the last emitted cursor', async (t) => {
  const { createServer } = await import('node:net');
  const { runAddressed } = await import('../../src/cli/addressed/index.js');
  const { addressedQuestion } = await import('../fixtures/interaction.js');
  const { Readable } = await import('node:stream');
  const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
  const { recipient } = addressedQuestion();
  const fixture = createServer((conn) => conn.once('data', (data) => {
    const request = JSON.parse(data.toString());
    assert.equal(request.op, 'agent.watch');
    conn.end(`${JSON.stringify({ type: 'agent.entry', entry: { seq: 7 } })}\n${JSON.stringify({ reqId: request.reqId, ok: true, seq: 11 })}\n`);
  }));
  await new Promise((resolve) => fixture.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const observed = [];
  await assert.rejects(runAddressed({ action: 'watch', args: [], since: '4', socketPath,
    whoami: async () => ({ status: 'resolved', agent: { id: recipient.agentId, process: recipient.process, scope: 'session' } }),
    readAgents: async () => null, processOps: {}, stdin: Readable.from([]), write: async (value) => { observed.push(value); },
  }), { code: 'WATCH_INTERRUPTED', message: /sequence 7/ });
  assert.deepEqual(observed, [{ type: 'agent.entry', entry: { seq: 7 } }]);
});

test('addressed rejects an unknown action before resolving identity or opening a socket', async (t) => {
  const { runAddressed } = await import('../../src/cli/addressed/index.js');
  const { Readable } = await import('node:stream');
  const p = await tempState(t);
  await assert.rejects(runAddressed({ action: 'unknown', args: ['11111111-1111-4111-8111-111111111111'],
    socketPath: join(p.stateDir, 'serve.sock'), whoami: async () => { assert.fail('unexpected identity lookup'); },
    stdin: Readable.from([]),
  }), { code: 'USAGE' });
});

test('addressed bounds message files and stdin before resolving identity', async (t) => {
  const { runAddressed } = await import('../../src/cli/addressed/index.js');
  const { Readable } = await import('node:stream');
  const p = await tempState(t), file = join(p.stateDir, 'large.json');
  const chunk = Buffer.alloc(512 * 1024, ' ');
  await writeFile(file, Buffer.concat([chunk, chunk, chunk]));
  async function* input() {
    for (let i = 0; i < 6; i++) yield chunk;
    assert.fail('input kept reading past its byte limit');
  }
  for (const path of [file, '-']) {
    await assert.rejects(runAddressed({ action: 'submit', args: [], file: path,
      socketPath: join(p.stateDir, 'serve.sock'), whoami: async () => { assert.fail('unexpected identity lookup'); },
      stdin: Readable.from(input()),
    }), { code: 'INPUT_TOO_LARGE' });
  }
});

test('addressed CLI carries a notice exchange from submit to receipt, withdrawal and recovery', { timeout: 30000 }, async (t) => {
  const { main } = await import('../../bin/relay.js');
  const { createProcessOps } = await import('../../src/index.js');
  const { randomUUID } = await import('node:crypto');
  const { Readable, Writable } = await import('node:stream');
  const { addressedNotice, addressedRegistry } = await import('../fixtures/interaction.js');
  const p = await tempState(t);
  await serveCli(t, p, { RELAY_ADDRESSED_ADMISSION: '1', RELAY_ADDRESSED_NOTICE_ADMISSION: '1' });
  const ops = createProcessOps(), now = Date.now();
  const make = () => addressedNotice({ createdAt: now, body: { expiresAt: now + 60_000 } });
  const { n, sender, recipient } = make();
  // Both sessions bind to live processes: this test process and a sleeper it owns.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => sleeper.kill());
  const rows = addressedRegistry({ ...sender, process: ops.handleOf(process.pid) }, { ...recipient, process: ops.handleOf(sleeper.pid) });
  for (const row of Object.values(rows)) Object.assign(row, {
    cwd: '/w', repoRoot: null, remote: null, projectKey: '/w', project: 'w', state: 'working', updatedAt: now,
  });
  const publish = (agents) => writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1, agents }), { mode: 0o600 });
  await publish(rows);
  const run = async (who, args, input = '') => {
    let stdout = '', stderr = '';
    const sink = (write) => new Writable({ write(buf, _enc, done) { write(String(buf)); done(); } });
    const code = await main(['addressed', ...args, '--json'], {
      env: { HOME: p.stateDir, RELAY_STATE_DIR: p.stateDir },
      whoami: async () => who, stdin: Readable.from([input]), stdout: sink((s) => { stdout += s; }), stderr: sink((s) => { stderr += s; }),
    });
    return { code, stdout, stderr, json: code === 0 ? JSON.parse(stdout) : JSON.parse(stderr) };
  };
  const as = (member) => ({ status: 'resolved', agent: rows[member.agentId] });
  const local = { status: 'outside', nativeSession: false };
  const submitted = await run(as(sender), ['submit', '--file', '-'], JSON.stringify(n));
  assert.equal(submitted.code, 0, submitted.stderr);
  assert.deepEqual([submitted.json.entry.kind, submitted.json.entry.route.recipient.process.pid], ['addressed-notice', sleeper.pid]);
  assert.deepEqual((await run(as(recipient), ['list'])).json.entries.map((e) => e.id), [n.id]);
  assert.equal((await run(as(recipient), ['get', n.id])).json.entry.route.receivedAt, null);
  for (const [who, args] of [[as(recipient), ['answer', '--file', '-']], [as(sender), ['take', n.id]], [local, ['recover', 'take', n.id]]]) {
    const answer = { schema: 1, id: randomUUID(), kind: 'answer', correlationId: n.id, from: n.to, to: n.from, createdAt: now, context: n.context,
      body: { answerId: randomUUID(), surface: 'cli', outcome: 'declined', artifactRevision: null, values: {} } };
    const refused = await run(who, args, JSON.stringify(answer));
    assert.deepEqual([refused.code, refused.json.error.detail.split(':')[0]], [1, 'NOT_A_QUESTION'], args.join(' '));
  }
  const pinned = await run(as(recipient), ['receive', n.id, '--revision', 'r1']);
  assert.deepEqual([pinned.code, pinned.json.error.detail.split(':')[0]], [1, 'INVALID_INPUT']);
  const received = await run(as(recipient), ['receive', n.id]);
  assert.deepEqual([received.code, received.json.entry.state], [0, 'received']);
  assert.equal((await run(as(sender), ['status', n.id])).json.entry.route.receivedAt, received.json.entry.route.receivedAt);
  const late = await run(as(sender), ['withdraw', n.id]);
  assert.deepEqual([late.code, late.json.error.detail.split(':')[0]], [1, 'RECEIVED']);
  const second = make().n, third = make().n;
  for (const message of [second, third]) assert.equal((await run(as(sender), ['submit', '--file', '-'], JSON.stringify(message))).code, 0);
  assert.deepEqual((await run(as(sender), ['withdraw', second.id])).json.entry.withdrawal, { reason: 'sender' });
  assert.equal((await run(local, ['recover', 'status', third.id])).json.entry.state, 'pending');
  assert.deepEqual((await run(local, ['recover', 'withdraw', third.id])).json.entry.withdrawal, { reason: 'user' });
  // A retry whose reply was lost: the recipient left the registry, so the CLI sends no recipient and the service replays.
  await publish({ [sender.agentId]: rows[sender.agentId] });
  const retry = await run(as(sender), ['submit', '--file', '-'], JSON.stringify(n));
  assert.deepEqual([retry.code, retry.json.entry.id, retry.json.entry.state], [0, n.id, 'received']);
  const changed = await run(as(sender), ['submit', '--file', '-'], JSON.stringify({ ...n, body: { ...n.body, text: 'changed' } }));
  assert.deepEqual([changed.code, changed.json.error.detail.split(':')[0]], [1, 'ID_CONFLICT']);
  const fresh = await run(as(sender), ['submit', '--file', '-'], JSON.stringify(make().n));
  assert.deepEqual([fresh.code, fresh.json.error.detail.split(':')[0]], [1, 'BINDING_UNCONFIRMED']);
});

test('submit retry after lost reply sends whatever recipient the CLI resolved and never refuses locally', async (t) => {
  const { createServer } = await import('node:net');
  const { runAddressed } = await import('../../src/cli/addressed/index.js');
  const { addressedNotice, addressedRegistry, HANDLE } = await import('../fixtures/interaction.js');
  const { Readable } = await import('node:stream');
  const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
  const { n, sender, recipient } = addressedNotice();
  const requests = [];
  const fixture = createServer((conn) => conn.once('data', (data) => {
    const request = JSON.parse(data.toString());
    requests.push(request);
    conn.end(`${JSON.stringify({ reqId: request.reqId, ok: true, entry: { id: n.id } })}\n`);
  }));
  await new Promise((resolve) => fixture.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const replacement = { ...recipient, process: { ...HANDLE, pid: 6666 } };
  const cases = [
    ['recipient exited', addressedRegistry(sender, recipient), recipient],
    ['recipient replaced', addressedRegistry(sender, replacement), replacement],
    ['recipient absent', addressedRegistry(sender), undefined],
    ['registry unreadable', null, undefined],
  ];
  for (const [label, rows, expected] of cases) {
    const written = [];
    await runAddressed({ action: 'submit', args: [], file: '-', socketPath,
      whoami: async () => ({ status: 'resolved', agent: { id: sender.agentId, process: sender.process, scope: 'session' } }),
      readAgents: async () => rows, processOps: { probe: () => ({ status: 'dead' }) },
      stdin: Readable.from([JSON.stringify(n)]), write: async (value) => { written.push(value); } });
    const request = requests.at(-1);
    assert.deepEqual([request.op, request.message, request.recipient], ['agent.submit', n, expected], label);
    assert.deepEqual(written.map((value) => /** @type {any} */ (value).entry), [{ id: n.id }], label);
  }
  // Recipient listing and watching opt into notices. The fixture closes each connection, which ends a watch.
  for (const action of ['list', 'watch']) {
    const listed = runAddressed({ action, args: [], socketPath,
      whoami: async () => ({ status: 'resolved', agent: { id: recipient.agentId, process: recipient.process, scope: 'session' } }),
      readAgents: async () => null, processOps: {}, stdin: Readable.from([]), write: async () => {} });
    if (action === 'watch') await assert.rejects(listed, { code: 'WATCH_INTERRUPTED' }); else await listed;
    assert.deepEqual([requests.at(-1).op, requests.at(-1).kinds], [`agent.${action}`, ['question', 'notice']]);
  }
});

test('addressed usage and message errors name notices', async (t) => {
  const { runAddressed } = await import('../../src/cli/addressed/index.js');
  const { addressedNotice } = await import('../fixtures/interaction.js');
  const { Readable } = await import('node:stream');
  const p = await tempState(t);
  const base = { socketPath: join(p.stateDir, 'serve.sock'), whoami: async () => { assert.fail('unexpected identity lookup'); } };
  for (const action of ['get', 'status', 'withdraw', 'receive']) {
    await assert.rejects(runAddressed({ ...base, action, args: ['not-a-uuid'], stdin: Readable.from([]) }), { code: 'USAGE', message: /question or notice UUID/ });
  }
  const { n } = addressedNotice();
  await assert.rejects(runAddressed({ ...base, action: 'submit', args: [], file: '-', stdin: Readable.from([JSON.stringify({ ...n, to: { kind: 'user' } })]) }),
    { code: 'INVALID_MESSAGE', message: /agent-addressed question or notice/ });
});

test('addressed context allows silently outside an eligible mid-turn tool call', async () => {
  const { main } = await import('../../bin/relay.js');
  const { Readable, Writable } = await import('node:stream');
  const run = async (input) => {
    let stdout = '', stderr = '';
    const sink = (write) => new Writable({ write(buf, _enc, done) { write(String(buf)); done(); } });
    const code = await main(['addressed', 'context'], { env: { HOME: '/nonexistent', RELAY_STATE_DIR: '/nonexistent' },
      stdin: Readable.from([input]), stdout: sink((s) => { stdout += s; }), stderr: sink((s) => { stderr += s; }) });
    return { code, stdout, stderr };
  };
  const stopFrame = { schema: 2, type: 'event', event: { harness: 'claude-code', kind: 'turn-end', nativeEvent: 'Stop',
    identity: { status: 'valid', value: { agentId: 'claude-code:s', sessionId: 's' } }, facts: { stopHookActive: { status: 'valid', value: false } } } };
  assert.deepEqual(await run(JSON.stringify(stopFrame)), { code: 0, stdout: '{"decision":"allow"}\n', stderr: '' });
  assert.deepEqual(await run('not json'), { code: 0, stdout: '{"decision":"allow"}\n', stderr: 'ADDRESSED_LOOKUP_FAILED: UNCONFIRMED\n' });
  // An identity whose agent ID is not the harness session it names is never bound.
  const mismatched = { schema: 2, type: 'event', deliveryDeadline: 1, sessionHandle: null, event: { harness: 'codex', kind: 'before-tool', nativeEvent: 'PreToolUse',
    identity: { status: 'valid', value: { agentId: 'claude-code:s', sessionId: 's' } }, facts: {} } };
  assert.deepEqual(await run(JSON.stringify(mismatched)), { code: 0, stdout: '{"decision":"allow"}\n', stderr: 'ADDRESSED_LOOKUP_FAILED: UNCONFIRMED\n' });
});
