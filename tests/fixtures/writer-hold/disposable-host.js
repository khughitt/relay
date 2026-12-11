// A disposable host for the writer-hold joint proof (tests/serve/writer-hold-proof.test.js):
// Relay's service from this tree, HQ's strong-hold guard, verifier and `hq quiesce` from a pinned
// HQ tree, and a disposable Tasks project, all under one temporary root. Each writer is a
// session.py process in its own transient user scope, renamed to its harness, that runs its
// tools, hooks and CLI calls as its own children; the local user is a session.py process
// detached from this process tree. Every environment is built key by key.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, renameSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SESSION = join(HERE, 'session.py');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The relay CLI, run with this tree's code. */
const RELAY = (tree) => `#!/bin/sh\nexec node ${tree}/bin/relay.js "$@"\n`;
/** `hq quiesce ...` with the run's qualification files in place of the checkout's local/harnesses/. */
const HQ = (tools, paths) => `#!/usr/bin/env python3
import os, sys
sys.path.insert(0, ${JSON.stringify(tools)})
from hq_cli import cli, quiesce
from quiet_host.strong.coverage import Paths
args = sys.argv[1:]
if args[:1] != ['quiesce']:
    sys.exit('proof hq: only hq quiesce is available')
sys.exit(quiesce.run(cli.parser().parse_args(args), dict(os.environ), ${paths}))
`;
/** The production verifier answers over the real /proc and cgroup tree. When the gate file
 * exists, an acquire observation is computed first, then held until the deliver file appears
 * (at most 900 ms, inside Relay's one-second bound), so a test can commit a change in between. */
const VERIFIER = (tools, paths, gate) => `#!/usr/bin/env -S python3 -S
import os, sys, time
sys.path.insert(0, ${JSON.stringify(tools)})
from quiet_host import verifier
from quiet_host.strong.coverage import Paths
from turn_pause.record import jdumps, jloads
GATE = ${JSON.stringify(gate)}
try:
    request = jloads(sys.stdin.read(verifier.IO_LIMIT + 1))
    reply = verifier.answer(request, ${paths}, os.environ, time.time_ns() // 1_000_000, '/proc', '/sys/fs/cgroup')
    if request.get('call') == 'observe' and request.get('permitted') == 'acquire' and os.path.exists(GATE + '/hold'):
        os.unlink(GATE + '/hold')
        with open(GATE + '/held', 'w') as f:
            f.write(jdumps(reply))
        stop = time.monotonic() + 0.9
        while not os.path.exists(GATE + '/deliver') and time.monotonic() < stop:
            time.sleep(0.01)
    sys.stdout.write(jdumps(reply) + '\\n')
except Exception as error:
    print(f'proof verifier: {type(error).__name__}: {error}', file=sys.stderr)
    sys.exit(1)
`;
/** HQ's binding record for one agent id, or null. */
const BINDING = (tools) => `#!/usr/bin/env python3
import json, os, sys
sys.path.insert(0, ${JSON.stringify(tools)})
from quiet_host import store
record = store.read_binding(dict(os.environ), sys.argv[1])
print(json.dumps(record.to_json() if record is not None else None))
`;

/** @param {{sustained:boolean, shutdown?:boolean, gaps?:string[]}} q @param {string} name */
const strongSection = (name, q) => `[${name}]\nversion = "proof"\nmode = "interactive"\nconfiguration = "proof"\n`
  + `sustained = ${q.sustained}\nshutdown = ${q.shutdown ?? false}\ngaps = ${JSON.stringify(q.gaps ?? [])}\n\n`;
const quietSection = (name) => `[${name}]\nversion = "proof"\nmode = "interactive"\nconfiguration = "proof"\n`
  + 'covered = true\ngaps = []\nstop_backstop = false\nresident = []\n\n';

/** @param {number} pid */
export function handleOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return { platform: 'linux', host: readFileSync('/proc/sys/kernel/hostname', 'utf8').trim(),
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), pid, start };
}

/** One JSON request to a session.py socket. @param {string} path @param {object} request */
function ask(path, request, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const conn = connect(path);
    let data = '';
    const timer = setTimeout(() => { conn.destroy(); reject(new Error(`session ${path} timed out`)); }, timeoutMs);
    conn.on('connect', () => conn.write(`${JSON.stringify(request)}\n`));
    conn.on('data', (chunk) => { data += chunk; });
    conn.on('error', (error) => { clearTimeout(timer); reject(error); });
    conn.on('end', () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(data);
        if (reply.error) reject(new Error(reply.error)); else resolve(reply);
      } catch (error) { reject(new Error(`session ${path}: ${data.slice(0, 300)}`)); }
    });
  });
}

/** @param {string} path @param {number} ms */
async function waitFor(path, ms = 15_000) {
  const stop = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > stop) throw new Error(`${path} did not appear within ${ms} ms`);
    await sleep(20);
  }
}

/** @param {{relayTree:string, hqTree:string, tasksBin:string}} options */
export async function createDisposableHost({ relayTree, hqTree, tasksBin }) {
  const root = mkdtempSync(join(tmpdir(), 'whp-'));
  const p = (...parts) => join(root, ...parts);
  for (const name of ['home', 'state', 'config', 'relay', 'bin', 'run', 'repo', 'gate', 'qualification', 'target']) {
    mkdirSync(p(name), { recursive: true, mode: 0o700 });
  }
  const tools = join(hqTree, 'tools');
  const qualification = { quiet: p('qualification', 'quiet-host-coverage.toml'),
    strong: p('qualification', 'strong-hold-coverage.toml'), harnesses: p('qualification', 'harnesses.toml') };
  const paths = `Paths(quiet=${JSON.stringify(qualification.quiet)}, strong=${JSON.stringify(qualification.strong)}, `
    + `harnesses=${JSON.stringify(qualification.harnesses)})`;
  const write = (path, text, mode = 0o644) => writeFileSync(path, text, { mode });
  write(p('bin', 'relay'), RELAY(relayTree), 0o755);
  write(p('bin', 'hq'), HQ(tools, paths), 0o755);
  write(p('bin', 'verifier'), VERIFIER(tools, paths, p('gate')), 0o755);
  write(p('bin', 'binding'), BINDING(tools), 0o755);
  symlinkSync(tasksBin, p('bin', 'tasks'));
  const env = { PATH: `${p('bin')}:${process.env.PATH}`, LANG: 'C.UTF-8', HOME: p('home'),
    XDG_STATE_HOME: p('state'), XDG_CONFIG_HOME: p('config'), RELAY_STATE_DIR: p('relay'),
    HQ_RELAY: p('bin', 'relay'), HQ_TASKS: p('bin', 'tasks'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'proof', GIT_AUTHOR_EMAIL: 'proof@example.invalid',
    GIT_COMMITTER_NAME: 'proof', GIT_COMMITTER_EMAIL: 'proof@example.invalid' };
  /** @type {Set<number>} */ const pids = new Set();
  /** @type {import('node:child_process').ChildProcess|null} */ let serve = null;
  let registryRevision = 0;
  const generation = randomUUID();
  /** @type {Map<string, ReturnType<typeof writerOf>>} */ const writers = new Map();

  // The local user, outside every agent session.
  const userSocket = p('run', 'user.sock');
  spawnSync('python3', [SESSION, userSocket, String(process.pid), '--detach'], { env, stdio: 'ignore' });
  await waitFor(userSocket);
  pids.add(Number(readFileSync(`${userSocket}.pid`, 'utf8')));
  /** @param {string[]} argv @param {{input?:string, timeout?:number, env?:Record<string,string>}} [o] */
  const user = (argv, o = {}) => ask(userSocket, { argv, env: { ...env, ...o.env }, cwd: p('repo'), input: o.input ?? '', timeout: o.timeout ?? 60 });

  /** @param {{harness?:'claude-code'|'codex', session?:string}} [o] */
  async function writerOf(name, { harness = 'claude-code', session = randomUUID() } = {}) {
    const agentId = `${harness}:${session}`;
    const socket = p('run', `${name}-${session.slice(0, 8)}.sock`);
    const native = harness === 'claude-code' ? { CLAUDE_CODE_SESSION_ID: session } : { CODEX_THREAD_ID: session };
    const child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'python3', SESSION, socket,
      String(process.pid), '--comm', harness === 'claude-code' ? 'claude' : 'codex'],
    { env: { ...env, ...native, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? '', DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? '' },
      stdio: 'ignore' });
    await waitFor(socket);
    const pid = /** @type {number} */ (child.pid);
    pids.add(pid);
    const handle = handleOf(pid);
    const cenv = { ...env, ...native };
    /** @param {string[]} argv @param {{input?:string, timeout?:number}} [o] */
    const run = (argv, o = {}) => ask(socket, { argv, env: cenv, cwd: p('repo'), input: o.input ?? '', timeout: o.timeout ?? 60 });
    let calls = 0;
    /** @param {string} event @param {object} payload */
    async function guard(event, payload) {
      const out = await run([join(tools, 'quiet-host-guard'), '--harness', harness, event],
        { input: JSON.stringify({ session_id: session, hook_event_name: event, ...payload }) });
      return { rc: out.rc, output: out.stdout.trim() ? JSON.parse(out.stdout) : null, stderr: out.stderr };
    }
    return {
      name, harness, session, agentId, pid, handle, member: { agentId, process: handle }, run, guard,
      /** One Bash call as the harness sends it: PreToolUse, the command if admitted, then PostToolUse. */
      async tool(command, o = {}) {
        const id = `${name}-${++calls}`;
        const pre = await guard('PreToolUse', { tool_name: 'Bash', tool_input: { command }, tool_use_id: id });
        const hook = pre.output?.hookSpecificOutput;
        const admitted = !(hook?.permissionDecision === 'deny');
        if (!admitted) return { admitted, reason: hook.permissionDecisionReason ?? '', result: null };
        const result = await run(['sh', '-c', command], o);
        await guard('PostToolUse', { tool_name: 'Bash', tool_input: { command }, tool_use_id: id,
          tool_response: { stdout: result.stdout, stderr: result.stderr, interrupted: false } });
        return { admitted, reason: null, result };
      },
      event: (event, payload = {}) => guard(event, payload),
      spawnBusy: async () => (await ask(socket, { spawn: ['sleep', '600'], env: cenv })).pid,
      killBusy: (busy) => ask(socket, { kill: busy }),
      async exit() {
        try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
        for (let i = 0; i < 100 && existsSync(`/proc/${pid}`); i++) await sleep(20);
        pids.delete(pid);
      },
    };
  }

  const host = {
    root, env, qualification, user,
    /** @param {Record<string,{sustained:boolean, shutdown?:boolean, gaps?:string[]}>} harnesses */
    qualify(harnesses) {
      write(qualification.quiet, Object.keys(harnesses).map(quietSection).join(''));
      write(qualification.strong, Object.entries(harnesses).map(([name, q]) => strongSection(name, q)).join(''));
      write(qualification.harnesses, Object.keys(harnesses).map((name) =>
        `[harnesses.${name}]\ncommand = "${name === 'claude-code' ? 'claude' : name}"\n\n`).join(''));
    },
    /** A change to the qualification after a hold opened: HQ reports its pinned configuration lost. */
    requalify() { writeFileSync(qualification.strong, `${readFileSync(qualification.strong, 'utf8')}\n# changed during the hold\n`); },
    /** A writer session; the same `session` again is a restarted incarnation.
     * @param {string} name @param {{harness?:'claude-code'|'codex', session?:string}} [o] */
    async writer(name, o) {
      const w = await writerOf(name, o);
      writers.set(w.agentId, w);
      return w;
    },
    /** Publish the registry rows of these writers (the whole registry). @param {Array<{agentId:string, harness:string, session:string, handle:object}>} rows */
    register(rows) {
      const now = Date.now();
      const agents = Object.fromEntries(rows.map((w) => [w.agentId, { id: w.agentId, harness: w.harness, sessionId: w.session,
        scope: 'session', process: w.handle, cwd: p('repo'), repoRoot: null, remote: null, projectKey: p('repo'),
        project: 'proof', state: 'working', updatedAt: now }]));
      const file = p('relay', 'agents.json');
      writeFileSync(`${file}.tmp`, JSON.stringify({ schema: 2, generation, revision: ++registryRevision, agents }), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
    /** @param {{admission?:boolean}} [o] */
    async serve({ admission = true } = {}) {
      const senv = { ...env, RELAY_HOLD_VERIFIER: p('bin', 'verifier'), ...(admission ? { RELAY_BROADCAST_ADMISSION: '1' } : {}) };
      const log = p('run', 'serve.log');
      const { openSync } = await import('node:fs');
      serve = spawn('node', [join(relayTree, 'bin', 'relay.js'), 'serve'], { env: senv, detached: true,
        stdio: ['ignore', openSync(log, 'a'), openSync(log, 'a')] });
      await waitFor(p('relay', 'serve.sock'));
    },
    /** @param {'SIGTERM'|'SIGKILL'} [signal] */
    async stopServe(signal = 'SIGTERM') {
      if (!serve) return;
      const child = serve;
      serve = null;
      // A service that already died emits no further exit event; never wait for one.
      if (child.exitCode === null && child.signalCode === null) {
        const done = new Promise((resolve) => child.once('exit', resolve));
        const group = -(/** @type {number} */ (child.pid));
        try { process.kill(group, signal); } catch { /* gone */ }
        if (await Promise.race([done.then(() => true), sleep(10_000).then(() => false)]) === false) {
          try { process.kill(group, 'SIGKILL'); } catch { /* gone */ }
          await done;
        }
      }
      rmSync(p('relay', 'serve.sock'), { force: true });
    },
    /** A raw request on Relay's socket, as any local client can send. @param {string} op @param {object} fields */
    socket(op, fields) {
      return new Promise((resolve, reject) => {
        const conn = connect(p('relay', 'serve.sock'));
        const reqId = randomUUID();
        let buffer = '';
        conn.on('connect', () => conn.write(`${JSON.stringify({ reqId, op, ...fields })}\n`));
        conn.on('data', (chunk) => {
          buffer += chunk;
          for (let i; (i = buffer.indexOf('\n')) >= 0;) {
            const message = JSON.parse(buffer.slice(0, i));
            buffer = buffer.slice(i + 1);
            if (message.reqId === reqId) { conn.end(); resolve(message); }
          }
        });
        conn.on('error', reject);
      });
    },
    /** Send a request on Relay's socket and never read its reply. @param {string} op @param {object} fields */
    sendOnly(op, fields) {
      const conn = connect(p('relay', 'serve.sock'));
      conn.on('connect', () => conn.write(`${JSON.stringify({ reqId: randomUUID(), op, ...fields })}\n`));
      conn.on('error', () => {});
      return () => conn.destroy();
    },
    /** Wait until some file in Relay's state directory holds `text` (a persisted operation ID). @param {string} text */
    async persisted(text, ms = 10_000) {
      const stop = Date.now() + ms;
      const scan = (dir) => readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory()
        ? scan(join(dir, e.name)) : e.isFile() && readFileSync(join(dir, e.name), 'latin1').includes(text));
      while (!scan(p('relay'))) {
        if (Date.now() > stop) throw new Error(`${text} was not persisted within ${ms} ms`);
        await sleep(10);
      }
    },
    /** Relay's view as the local user. @param {string} id */
    async status(id) {
      const out = await user(['relay', 'broadcast', 'status', id]);
      if (out.rc !== 0) throw new Error(`relay broadcast status: ${out.stdout}${out.stderr}`);
      return JSON.parse(out.stdout);
    },
    /** @param {string} agentId */
    binding(agentId) {
      const out = spawnSync('python3', [p('bin', 'binding'), agentId], { env, encoding: 'utf8' });
      return JSON.parse(out.stdout);
    },
    /** @param {string} id */
    fence(id) {
      for (const dir of [p('state', 'hq', 'quiesce', 'fences'), p('state', 'hq', 'quiesce', 'fences', 'closed')]) {
        if (existsSync(join(dir, `${id}.json`))) return JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8'));
      }
      return null;
    },
    async claims() {
      const out = await user(['tasks', 'claims', '--json']);
      return JSON.parse(out.stdout).claims;
    },
    async parked() {
      const out = await user(['tasks', 'list', '--parked', '--json']);
      return JSON.parse(out.stdout).tasks ?? [];
    },
    gate: { hold: () => write(p('gate', 'hold'), ''), held: () => existsSync(p('gate', 'held')),
      deliver: () => write(p('gate', 'deliver'), ''),
      reset: () => { for (const f of readdirSync(p('gate'))) rmSync(p('gate', f)); } },
    target: (name) => p('target', name),
    serveLog: () => existsSync(p('run', 'serve.log')) ? readFileSync(p('run', 'serve.log'), 'utf8') : '',
    async close({ keep = false } = {}) {
      await host.stopServe('SIGKILL');
      for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      await sleep(200);
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      if (!keep) rmSync(root, { recursive: true, force: true });
    },
  };
  return host;
}
