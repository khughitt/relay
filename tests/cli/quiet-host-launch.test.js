import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { tempState } from '../fixtures/relay-state.js';
import { cliEnv, BIN } from '../fixtures/cli-interaction.js';
import { spawnLines } from '../fixtures/spawn-lines.js';
import { HANDLE } from '../fixtures/interaction.js';
import { openInbox } from '../../src/serve/inbox.js';
import { serveSocket } from '../../src/serve/socket.js';
import { servePaths } from '../../src/serve/socket-path.js';
import { createProcessOps } from '../../src/bus/proc.js';
import { enterLaunch, leaveLaunch } from '../../src/cli/quiet-host-launch.js';
import { main } from '../../bin/relay.js';

const user = { kind: 'local-user' };
const launcher = createProcessOps().handleOf(process.pid);
const fields = (patch = {}) => ({ id: randomUUID(), launcher, label: 'band attempt worker 1', ...patch });
const never = new AbortController().signal;

// A real relay serve on a temp state, its clock the wall clock the CLI compares expiries with.
async function real(t) {
  const p = await tempState(t);
  const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers: () => ({}),
    quietHost: { host: HANDLE.host, readRegistry: async () => null, verify: async ({ call }) => call === 'authorize' ? { authorized: true } : null } });
  const socketPath = servePaths(p.stateDir).socketPath;
  const server = await serveSocket({ inbox, socketPath, processOps: createProcessOps(), log() {} });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await server.close(); } };
  t.after(stop);
  const hold = async (ms) => {
    const now = Date.now(), h = { id: randomUUID(), actor: user, deadline: now + 10, expiresAt: now + ms, exemption: null };
    await inbox.quietHost.open(h);
    return h;
  };
  const close = (id) => inbox.quietHost.close({ actor: user, id, operationId: randomUUID() });
  const extend = (h, expiresAt) => inbox.quietHost.extend({ actor: user, id: h.id, operationId: randomUUID(), revision: 1, expiresAt });
  const launch = (id) => inbox.retained().find((e) => e.id === id && e.kind === 'launch') ?? null;
  return { p, inbox, socketPath, stop, hold, close, extend, launch };
}
// A minimal socket server whose replies the test chooses; respond returns a reply, or nothing to stay silent.
async function fake(t, respond) {
  const p = await tempState(t);
  const socketPath = servePaths(p.stateDir).socketPath;
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  const requests = [], sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
    createInterface({ input: socket }).on('line', async (line) => {
      const req = JSON.parse(line);
      requests.push(req);
      const reply = await respond(req);
      if (reply && !socket.destroyed) socket.write(`${JSON.stringify({ reqId: req.reqId, ...reply })}\n`);
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  let stopped = false;
  const stop = () => { if (stopped) return Promise.resolve(); stopped = true; for (const s of sockets) s.destroy(); return new Promise((resolve) => server.close(resolve)); };
  t.after(stop);
  return { p, socketPath, requests, stop };
}
const failure = (code) => ({ ok: false, error: { code, message: code } });
const elapsed = async (fn) => { const start = performance.now(); const value = await fn(); return { value, ms: performance.now() - start }; };

// The CLI in-process, with no agent session: whoami throws, as outside any harness.
async function cli(p, args) {
  let out = '', err = '';
  const sink = (fn) => new Writable({ write(chunk, _encoding, done) { fn(String(chunk)); done(); } });
  const code = await main(['--json', 'quiet-host', ...args], { env: cliEnv(p), stdin: Readable.from([]),
    whoami: async () => { throw new Error('no agent session'); },
    stdout: sink((s) => { out += s; }), stderr: sink((s) => { err += s; }) });
  return { code, err, json: out.trim() ? JSON.parse(out) : null };
}

test('proof 6: an unreachable, older or failing service is unknown', async (t) => {
  const missing = join((await tempState(t)).stateDir, 'none.sock');
  assert.deepEqual(await enterLaunch(missing, fields(), null, never), { state: 'unknown' });
  assert.deepEqual(await leaveLaunch(missing, randomUUID()), { state: 'unknown' });
  for (const reply of [failure('UNKNOWN_OP'), failure('IO_ERROR'), failure('STORE_FAILED'), { ok: true, outcome: 'maybe' }]) {
    const f = await fake(t, () => reply);
    assert.deepEqual(await enterLaunch(f.socketPath, fields(), null, never), { state: 'unknown' }, JSON.stringify(reply));
  }
});

test('proof 6: a service that never replies is unknown after the request timeout', { timeout: 15000 }, async (t) => {
  const f = await fake(t, () => undefined);
  const { value, ms } = await elapsed(() => enterLaunch(f.socketPath, fields(), null, never));
  assert.deepEqual(value, { state: 'unknown' });
  assert.ok(ms >= 4900 && ms < 7000, `${ms}`);
});

test('refused is exactly the listed codes; an ended launch replays ended', async (t) => {
  for (const code of ['CAPACITY', 'BINDING_UNCONFIRMED', 'ID_CONFLICT', 'INVALID_INPUT']) {
    const f = await fake(t, () => failure(code));
    assert.deepEqual(await enterLaunch(f.socketPath, fields(), null, never), { state: 'refused', code });
  }
  const id = randomUUID();
  const ended = await fake(t, (req) => req.op === 'quiet-host.enter' ? { ok: true, outcome: 'ended', id, end: 'left' }
    : failure('NOT_FOUND'));
  assert.deepEqual(await enterLaunch(ended.socketPath, fields({ id }), null, never), { state: 'ended', end: 'left' });
  assert.deepEqual(await leaveLaunch(ended.socketPath, randomUUID()), { state: 'refused', code: 'NOT_FOUND' });
});

test('proof 8: a wait against a service down from the start is unknown at once', async (t) => {
  const missing = join((await tempState(t)).stateDir, 'none.sock');
  const { value, ms } = await elapsed(() => enterLaunch(missing, fields(), 5000, never));
  assert.deepEqual(value, { state: 'unknown' });
  assert.ok(ms < 1000, `${ms}`);
});

test('proof 8: held, then the hold closes during the wait: admitted', async (t) => {
  const s = await real(t);
  const h = await s.hold(10000);
  const f = fields();
  const waiting = enterLaunch(s.socketPath, f, 5000, never);
  await delay(300);
  await s.close(h.id);
  assert.deepEqual(await waiting, { state: 'admitted', id: f.id });
  assert.equal(s.launch(f.id).state, 'open');
});

test('proof 8: held, then the service stops: held at a limit before the expiry', async (t) => {
  const s = await real(t);
  const h = await s.hold(4000);
  const waiting = elapsed(() => enterLaunch(s.socketPath, fields(), 1200, never));
  await delay(300);
  await s.stop();
  const { value, ms } = await waiting;
  assert.deepEqual(value, { state: 'held', holds: [{ id: h.id, expiresAt: h.expiresAt }] });
  assert.ok(ms >= 1100 && ms < 2500, `${ms}`);
});

test('proof 8: held, then the service stops: unknown only after the expiry it was told', async (t) => {
  const s = await real(t);
  const h = await s.hold(1500);
  const waiting = enterLaunch(s.socketPath, fields(), 4000, never);
  await delay(300);
  await s.stop();
  assert.deepEqual(await waiting, { state: 'unknown' });
  assert.ok(Date.now() >= h.expiresAt);
});

test('review focus 5: an extension seen during the wait moves the expiry unknown waits for', { timeout: 10000 }, async (t) => {
  const s = await real(t);
  const h = await s.hold(1200);
  const waiting = enterLaunch(s.socketPath, fields(), 6000, never);
  await delay(200);
  const extended = Date.now() + 2800;
  await s.extend(h, extended);
  await delay(1300); // past the first expiry, after at least one retry saw the extension
  await s.stop();
  assert.deepEqual(await waiting, { state: 'unknown' });
  assert.ok(Date.now() >= extended, `${extended - Date.now()} ms early`);
});

test('proof 8: cancelling a held wait leaves no open launch', async (t) => {
  const s = await real(t);
  await s.hold(10000);
  const f = fields(), controller = new AbortController();
  const waiting = enterLaunch(s.socketPath, f, 5000, controller.signal);
  await delay(300);
  controller.abort();
  assert.deepEqual(await waiting, { state: 'cancelled', leave: 'not admitted' });
  assert.equal(s.launch(f.id), null);
});

for (const outcome of ['answers admitted', 'stops']) {
  test(`cancelling an in-flight enter sends leave when the service ${outcome}`, async (t) => {
    const release = Promise.withResolvers();
    let entered = Promise.withResolvers();
    const f = await fake(t, async (req) => {
      if (req.op === 'quiet-host.enter') { entered.resolve(); await release.promise; return { ok: true, outcome: 'admitted', id: req.id }; }
      return { ok: true, id: req.id, state: 'ended', end: 'left' };
    });
    const launch = fields(), controller = new AbortController();
    const waiting = enterLaunch(f.socketPath, launch, null, controller.signal);
    await entered.promise;
    controller.abort();
    await delay(50);
    if (outcome === 'stops') await f.stop();
    release.resolve();
    const result = await waiting;
    if (outcome === 'stops') assert.deepEqual(result, { state: 'cancelled', leave: 'unknown' });
    else {
      assert.deepEqual(result, { state: 'cancelled', leave: 'ended' });
      assert.deepEqual(f.requests.map((r) => [r.op, r.id]), [['quiet-host.enter', launch.id], ['quiet-host.leave', launch.id]]);
    }
  });
}

test('CLI: admitted outside any agent session, then leave; outcomes map to exit codes', async (t) => {
  const s = await real(t);
  const id = randomUUID(), pid = String(process.pid);
  const admitted = await cli(s.p, ['enter', id, '--pid', pid, '--label', 'worker']);
  assert.deepEqual([admitted.code, admitted.json], [0, { state: 'admitted', id }], admitted.err);
  const left = await cli(s.p, ['leave', id]);
  assert.deepEqual([left.code, left.json], [0, { state: 'ended', end: 'left' }]);
  assert.deepEqual((await cli(s.p, ['leave', id])).code, 0);
  const replay = await cli(s.p, ['enter', id, '--pid', pid, '--label', 'worker']);
  assert.deepEqual([replay.code, replay.json], [1, { state: 'ended', end: 'left' }]);
  const conflict = await cli(s.p, ['enter', id, '--pid', pid, '--label', 'other']);
  assert.deepEqual([conflict.code, conflict.json], [1, { state: 'refused', code: 'ID_CONFLICT' }]);
  const unknownLeave = await cli(s.p, ['leave', randomUUID()]);
  assert.deepEqual([unknownLeave.code, unknownLeave.json], [1, { state: 'refused', code: 'NOT_FOUND' }]);
  const h = await s.hold(10000);
  const held = await cli(s.p, ['enter', randomUUID(), '--pid', pid, '--label', 'worker']);
  assert.deepEqual([held.code, held.json], [3, { state: 'held', holds: [{ id: h.id, expiresAt: h.expiresAt }] }]);
  await s.stop();
  assert.deepEqual((await cli(s.p, ['enter', randomUUID(), '--pid', pid, '--label', 'worker'])).code, 5);
  assert.deepEqual(await cli(s.p, ['leave', id]).then((r) => [r.code, r.json]), [5, { state: 'unknown' }]);
});

test('CLI: an uncapturable launcher is refused without a request; bad usage exits 2', async (t) => {
  const f = await fake(t, () => failure('IO_ERROR'));
  const gone = await cli(f.p, ['enter', randomUUID(), '--pid', '2147483646', '--label', 'worker']);
  assert.deepEqual([gone.code, gone.json], [1, { state: 'refused', code: 'BINDING_UNCONFIRMED' }]);
  assert.deepEqual(f.requests, []);
  assert.equal((await cli(f.p, ['enter', randomUUID(), '--pid', String(process.pid)])).code, 2);
  assert.equal((await cli(f.p, ['enter', randomUUID(), '--pid', 'abc', '--label', 'worker'])).code, 2);
  assert.equal((await cli(f.p, ['enter', randomUUID(), '--pid', String(process.pid), '--label', 'w', '--wait-ms', '-1'])).code, 2);
});

test('CLI: SIGTERM during a held wait exits 4 and leaves no open launch', async (t) => {
  const s = await real(t);
  await s.hold(10000);
  const id = randomUUID();
  const proc = spawnLines(t, BIN, ['--json', 'quiet-host', 'enter', id, '--pid', String(process.pid), '--label', 'worker', '--wait-ms', '8000'],
    { env: cliEnv(s.p) });
  await delay(800);
  proc.child.kill('SIGTERM');
  assert.deepEqual(await proc.next((m) => 'state' in m, 5000), { state: 'cancelled', leave: 'not admitted' });
  assert.equal((await proc.exited).code, 4);
  assert.equal(s.launch(id), null);
});
