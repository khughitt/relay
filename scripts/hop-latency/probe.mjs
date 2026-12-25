// What does the local hop from an HTTP adapter to relay serve add to a phone's request? Usage:
//   node scripts/hop-latency/probe.mjs [--reads N] [--writes N] [--out FILE]
// It starts a relay serve with built-in HTTP and an adapter.mjs beside it, both under the Node that runs the probe
// and in a temporary directory, and sends each request to both, alternately and one at a time: point reads of
// pending questions, then answers and defers of fresh ones. statistics.mjs holds the bound; a run over it is
// repeated twice. The result is one JSON object on stdout and in FILE. Exit 0: within the bound. 1: a breach.
// 2: not measured. Writes are durable, so TMPDIR decides what they cost: a tmpfs makes them nearly free.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { availableParallelism, hostname, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectSocket } from '../../src/serve/client.js';
import { servePaths } from '../../src/serve/socket-path.js';
import { added, quantile, verdict } from './statistics.mjs';

const RELAY = fileURLToPath(new URL('../..', import.meta.url)), ADAPTER = fileURLToPath(new URL('adapter.mjs', import.meta.url));
const WARMUP = { read: 200, write: 20 }; // untimed requests per path before each operation's samples
const READ_SET = 50; // pending questions the reads take in turn
const SIGNALS = { SIGINT: 130, SIGTERM: 143 };

function options() {
  const { values } = parseArgs({ options: { reads: { type: 'string', default: '3000' }, writes: { type: 'string', default: '1000' }, out: { type: 'string' } } });
  const count = (name) => {
    if (!/^[1-9][0-9]*$/.test(values[name])) throw new Error(`--${name} must be a positive integer`);
    return Number(values[name]);
  };
  return { reads: count('reads'), writes: count('writes'), out: values.out };
}

// The processes and the directory this probe made. stop() ends the processes, waits for them and lets no other
// start; the exit handler removes the directory, and kills whatever stop() was never reached for.
function workspace() {
  const directory = mkdtempSync(join(tmpdir(), 'relay-hop-')), children = [];
  let stopping = false;
  process.on('exit', () => {
    for (const { process: child, running } of children) if (running()) child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: join(directory, 'home'), RELAY_STATE_DIR: join(directory, 'state') };
  mkdirSync(env.HOME);
  return {
    directory, env,
    start(name, args, settings = {}) {
      if (stopping) throw new Error(`${name} not started: the probe is stopping`);
      const child = spawn(process.execPath, args, { cwd: directory, env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'pipe'] });
      const started = { process: child, exited: once(child, 'exit'), log: '', running: () => child.exitCode === null && child.signalCode === null,
        check() { if (!started.running()) throw new Error(`${name} exited: ${child.signalCode ?? child.exitCode}\n${started.log}`); } };
      child.stderr.setEncoding('utf8').on('data', (text) => { started.log = (started.log + text).slice(-4000); });
      children.push(started);
      return started;
    },
    logs: () => children.map(({ log }) => log).join(''),
    async stop() {
      stopping = true;
      await Promise.all(children.map(async ({ process: child, exited, running }) => {
        if (!running()) return;
        child.kill('SIGTERM');
        const patience = setTimeout(() => child.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(patience);
      }));
    },
  };
}

// RELAY_HTTP_PORT refuses 0, so a free port is found first.
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

// Polls attempt until it gives a value, for as long as the child it depends on runs.
async function ready(child, attempt) {
  const deadline = performance.now() + 15_000;
  for (;;) {
    child.check();
    const value = await attempt();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`not ready after 15 s\n${child.log}`);
    await sleep(25);
  }
}

// One path to the inbox, over one kept-alive connection. A request resolves to the entry it returned and the time
// it took, from sending it to having parsed its reply.
function client(port) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  return async (method, path, body) => {
    const text = body && JSON.stringify(body), start = performance.now();
    const headers = body && { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) };
    const { status, reply } = await new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, method, path: `/v1/inbox${path}`, agent, headers }, (response) => {
        let reply = '';
        response.setEncoding('utf8').on('data', (chunk) => { reply += chunk; }).on('error', reject)
          .on('end', () => resolve({ status: response.statusCode, reply }));
      }).on('error', reject).end(text);
    });
    if (status !== 200) throw new Error(`${method} ${path} on port ${port}: ${status} ${reply.slice(0, 300)}`);
    const { entry } = JSON.parse(reply);
    return { entry, ms: performance.now() - start };
  };
}

function question() {
  const id = randomUUID(), now = Date.now();
  return { schema: 1, id, kind: 'question', correlationId: id, from: { kind: 'agent', agentId: 'claude-code:hop-latency' }, to: { kind: 'user' },
    createdAt: now, context: { project: null, taskId: null, cwd: '/probe' },
    body: { class: 'clarification', expiresAt: now + 3_600_000, native: null, artifact: null, supersedes: null,
      items: [{ id: 'q1', header: 'Shape', prompt: 'Which shape?', type: 'single',
        options: [{ id: 'o1', label: 'Circle', description: null }, { id: 'o2', label: 'Square', description: 'Four sides' }],
        recommended: null, allowOther: true, maxLength: null }] } };
}
async function ask(asker, count) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const { entry, error } = await asker.request('ask', { message: question(), waiter: null, handback: false });
    if (entry?.state !== 'pending') throw new Error(`a question was not admitted: ${JSON.stringify(error)}`);
    ids.push(entry.id);
  }
  return ids;
}

// The three operations: how each is sent, and what its entry looks like once it has been done.
const answer = () => ({ answerId: randomUUID(), outcome: 'answered', artifactRevision: null, values: { q1: { type: 'choice', optionIds: ['o2'] } } });
const OPERATIONS = {
  read: { send: (request, id) => request('GET', `/${id}`), done: (entry) => entry.state === 'pending' },
  answer: { send: (request, id) => request('POST', `/${id}/answer`, answer()), done: (entry) => entry.state === 'answered' },
  defer: { send: (request, id) => request('POST', `/${id}/defer`, {}), done: (entry) => entry.presentation === 'desktop' },
};

const microseconds = ({ p50, p99 }) => ({ p50: Math.round(p50 * 1000) / 1000, p99: Math.round(p99 * 1000) / 1000 });
// Sends one operation down both paths, alternately, so that drift on the host falls on both. ids gives each path
// its question for each turn; the first warmup turns are not counted.
async function sample(operation, paths, turns, warmup, ids) {
  const { send, done } = OPERATIONS[operation], samples = { builtin: [], adapter: [] };
  for (let turn = 0; turn < warmup + turns; turn++) {
    for (const path of ['builtin', 'adapter']) {
      const id = ids(path, turn), { entry, ms } = await send(paths[path], id);
      if (entry.id !== id || !done(entry)) throw new Error(`the ${operation} by ${path} was not done: ${JSON.stringify(entry).slice(0, 300)}`);
      if (turn >= warmup) samples[path].push(ms);
    }
  }
  const summary = (path) => ({ count: samples[path].length, ...microseconds({ p50: quantile(samples[path], 0.5), p99: quantile(samples[path], 0.99) }) });
  return { builtin: summary('builtin'), adapter: summary('adapter'), added: microseconds(added(samples.adapter, samples.builtin)) };
}

async function measure({ reads, writes }, work) {
  const describe = ['--no-optional-locks', '-C', RELAY, 'describe', '--always', '--dirty', '--abbrev=40', '--exclude=*'];
  const revision = execFileSync('git', describe, { env: work.env, encoding: 'utf8' }).trim();
  const port = await freePort(), service = work.start('relay serve', [join(RELAY, 'bin/relay.js'), 'serve'], { RELAY_HTTP_PORT: String(port) });
  service.process.stdout.resume();
  const builtin = client(port);
  await ready(service, () => builtin('GET', '').then(() => true, () => false)); // built-in HTTP listens after the socket does
  const adapter = work.start('adapter', [ADAPTER]);
  let adapterPort = '';
  adapter.process.stdout.setEncoding('utf8').on('data', (text) => { adapterPort += text; });
  const paths = { builtin, adapter: client(await ready(adapter, () => adapterPort.endsWith('\n') && Number(adapterPort))) };
  const pids = { service: service.process.pid, adapter: adapter.process.pid };
  process.stderr.write(`started ${JSON.stringify({ ...pids, directory: work.directory })}\n`);

  const asker = await connectSocket(servePaths(work.env.RELAY_STATE_DIR).socketPath);
  const readSet = await ask(asker, READ_SET);
  async function run() {
    const result = { startedAt: new Date().toISOString(), loadavg: loadavg() };
    result.read = await sample('read', paths, reads, WARMUP.read, (path, turn) => readSet[turn % READ_SET]);
    for (const operation of ['answer', 'defer']) {
      const count = WARMUP.write + writes, fresh = { builtin: await ask(asker, count), adapter: await ask(asker, count) };
      result[operation] = await sample(operation, paths, writes, WARMUP.write, (path, turn) => fresh[path][turn]);
    }
    return result;
  }
  const measuredAt = new Date().toISOString(), runs = [await run()];
  if (verdict(runs).outcome === 'repeat') runs.push(await run(), await run());
  return { measuredAt, node: process.version, host: hostname(), cores: availableParallelism(), tmpdir: tmpdir(), revision,
    unit: 'milliseconds per request, one in flight', warmup: WARMUP, pids, runs, verdict: verdict(runs) };
}

async function main() {
  const { out, ...counts } = options();
  const interrupted = new Promise((resolve) => { for (const signal of Object.keys(SIGNALS)) process.on(signal, () => resolve({ signal })); });
  const work = workspace();
  let result, signal;
  try { ({ result, signal } = await Promise.race([measure(counts, work).then((measured) => ({ result: measured })), interrupted])); }
  catch (error) { process.stderr.write(work.logs()); throw error; }
  finally { await work.stop(); }
  if (signal) return SIGNALS[signal];
  const text = `${JSON.stringify(result, null, 2)}\n`;
  process.stdout.write(text);
  if (out) writeFileSync(out, text);
  return result.verdict.outcome === 'pass' ? 0 : 1;
}

try { process.exitCode = await main(); }
catch (error) { console.error(error); process.exitCode = 2; }
