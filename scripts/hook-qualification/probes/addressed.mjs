// @ts-check
// Addressed delivery pilot. Two ordinary Claude Code sessions use separate stub models,
// one disposable store, and one independently recorded recipient turn boundary.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { adapterFor } from '../../../src/adapters/index.js';
import { createProcessOps } from '../../../src/bus/proc.js';
import { paths } from '../../../src/bus/paths.js';
import { readSnapshot } from '../../../src/bus/transaction.js';
import { checkBudget, budgetFor, validateSubscribers } from '../../../src/subscribers.js';
import { connectSocket } from '../../../src/serve/client.js';
import { runServe } from '../../../src/serve/serve.js';
import { interfaces } from './cli.mjs';
import { delay, harnessPath, liveEnvironment, ownedProcesses, privateTmux, seedClaudeHome, shellQuote, startStubModel } from '../live.mjs';

const self = fileURLToPath(import.meta.url);
const checkout = resolve(dirname(self), '../../..');
const relay = join(checkout, 'bin', 'relay.js');
const node = process.execPath;
const permissionMode = 'default';
const empty = { schema: 3, searchPath: [], subscribers: [] };
const optional = { name: 'addressed-delivery', purpose: 'addressed-delivery', role: 'guard', kinds: ['turn-end'],
  harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750 };
const digest = (/** @type {string|Buffer} */ bytes) => createHash('sha256').update(bytes).digest('hex');
const read = (/** @type {string} */ file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (/** @type {string} */ file, /** @type {unknown} */ value) => {
  const temp = `${file}.writing`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
};
function need(/** @type {unknown} */ ok, /** @type {string} */ message) { if (!ok) throw new Error(message); }

/** @param {unknown} value @param {string} expected */
/** @returns {boolean} */
function contains(value, expected) {
  if (typeof value === 'string') return value.includes(expected);
  return value !== null && typeof value === 'object' && Object.values(value).some((part) => contains(part, expected));
}

/** @param {{pausedAt:number, submitted:any, stops:any[], requests:any[], received:any, answered:any, consumed:any, replayed:any}} facts */
export function judgeAddressed({ pausedAt, submitted, stops, requests, received, answered, consumed, replayed }) {
  const question = submitted?.question, id = question?.id, revision = question?.body?.artifact?.revision;
  const actor = submitted?.route?.addressed;
  const scoped = stops.filter((event) => event.session === actor?.recipient?.agentId && event.started >= pausedAt)
    .sort((a, b) => a.started - b.started);
  const firstIndex = scoped.findIndex((event) => event.event === 'Stop');
  const first = firstIndex < 0 ? null : scoped[firstIndex];
  const next = first === null ? null : scoped[firstIndex + 1];
  const decision = first?.finished?.reply;
  let firstBoundary = 'unknown';
  if (id && first && first.retry === false && first.started >= submitted.updatedAt && decision
      && first.handle && isDeepStrictEqual(first.handle, actor.recipient.process)) {
    const immediate = requests.filter((request) => request.at >= first.finished.finished && (!next || request.at < next.started))
      .sort((a, b) => a.at - b.at)[0];
    firstBoundary = decision.decision === 'block' && typeof decision.reason === 'string' && decision.reason.includes(id)
      ? (contains(immediate?.messages, decision.reason) ? 'delivered' : 'unknown') : 'missed';
  }
  const retryAllowed = !!first && !!next && next.started >= first.finished?.finished && next.event === 'Stop'
    && isDeepStrictEqual(first.handle, next.handle) && next.retry === true && next.finished?.reply?.decision === 'allow';
  const receipt = received?.id === id && Number.isSafeInteger(received?.route?.addressed?.receivedAt)
    && received.route.addressed.receivedAt >= submitted.updatedAt;
  const preserved = !!id && !!revision && actor?.sender?.agentId && actor?.recipient?.agentId
    && receipt && answered?.state === 'answered' && answered.seq > received.seq
    && answered.answer?.correlationId === id && answered.answer.body.artifactRevision === revision
    && answered.answer.from.agentId === actor.recipient.agentId && answered.answer.to.agentId === actor.sender.agentId
    && consumed?.id === id && consumed?.state === 'consumed' && consumed.seq > answered.seq
    && consumed.route.addressed.consumedBy?.agentId === actor.sender.agentId
    && replayed?.id === id && replayed?.seq === consumed.seq
    && JSON.stringify(replayed?.answer) === JSON.stringify(answered.answer)
    && JSON.stringify(replayed?.route) === JSON.stringify(consumed.route);
  return { firstBoundary, retryAllowed, receipt, preserved: !!preserved, passed: firstBoundary === 'delivered' && retryAllowed && !!preserved };
}

/** A wrapper run by the native harness. Its input observation precedes relay processing. */
function trace(/** @type {string} */ config, /** @type {string} */ evidence, /** @type {string} */ outerMs, /** @type {string} */ event, /** @type {string} */ label) {
  const raw = readFileSync(0, 'utf8'), payload = JSON.parse(raw), key = join(evidence, randomUUID());
  const pid = adapterFor('claude-code').resolveSessionPid();
  let handle = null;
  if (pid !== null) {
    try { handle = createProcessOps().handleOf(pid); } catch { /* The trace records the missing binding below. */ }
  }
  const recorded = process.env.RELAY_PILOT_HIDE_STOP !== '1' || event !== 'Stop';
  if (recorded) write(`${key}.start.json`, { event, label, session: `claude-code:${payload.session_id}`, handle,
    retry: payload.stop_hook_active ?? null, started: Date.now() });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME, RELAY_STATE_DIR: process.env.RELAY_STATE_DIR };
  const result = spawnSync(node, [relay, 'hook', '--harness', 'claude-code', '--outer-ms', outerMs, '--subscribers', config, event],
    { env, input: raw, encoding: 'utf8', timeout: Number(outerMs), maxBuffer: 128 * 1024 });
  let reply = null;
  try { reply = result.stdout?.trim() ? JSON.parse(result.stdout) : result.status === 0 ? { decision: 'allow' } : null; } catch {}
  const diagnostic = result.stderr?.split('\n').find((line) => /^ADDRESSED_DELIVERY_FAILED: /.test(line)) ?? null;
  if (recorded) write(`${key}.finish.json`, { status: result.status, reply, diagnostic, finished: Date.now() });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  process.exitCode = result.status ?? 1;
}

/** @param {string} pane */
export function claudePromptReady(pane) {
  return /^─{8,}[ \t]*\r?\n❯[^\S\r\n]*\r?\n─{8,}[ \t]*$/mu.test(pane);
}

/**
 * @param {string} pane @param {string} label
 * @param {{event:string, label:string, session:string, handle:import('../../../src/types.js').Handle|null, finished:{status:number|null}|null}[]} events
 * @param {Record<string, {process:import('../../../src/types.js').Handle|null}>} agents
 */
export function claudeSessionReady(pane, label, events, agents) {
  return claudePromptReady(pane) && events.some((event) =>
    event.label === label && event.event === 'SessionStart' && event.finished?.status === 0
    && event.handle !== null && isDeepStrictEqual(agents[event.session]?.process, event.handle));
}

/** @param {string} pane */
export function claudeManualStartupKey(pane) {
  if (!pane.includes('Make auto mode your default permission mode?')) return null;
  const [first, second] = pane.trimEnd().split('\n').slice(-2).map((line) => line.trim());
  const auto = 'Yes, set auto mode as my default permission mode';
  const manual = 'No, keep manual mode';
  if (first === `❯ ${auto}` && second === manual) return 'Down';
  if (first === auto && second === `❯ ${manual}`) return 'Enter';
  return null;
}

const quoteCommand = (/** @type {string[]} */ words) => words.map(shellQuote).join(' ');
/** @typedef {{tool:'Bash', input:{command:string, description:string}} | {text:string} | {error:number}} StubReply */

/** @param {string} script @param {string} description @returns {StubReply} */
function bash(script, description) {
  need(/^\/[A-Za-z0-9/_-]+\.sh$/u.test(script), 'expected a shell-safe fixture script path');
  return { tool: 'Bash', input: { command: `/bin/sh ${script}`, description } };
}

/** @param {StubReply[]} replies */
export function claudeFixturePermissions(replies) {
  const allow = replies.flatMap((reply) => 'tool' in reply ? [`Bash(${reply.input.command})`] : []);
  return { defaultMode: permissionMode, allow };
}

async function preflight() {
  const visible = interfaces();
  need(visible.length === 1 && visible[0] === 'lo', 'use a network namespace with only loopback');
  const { RELAY_PILOT_HOST_MARKER: marker, RELAY_PILOT_HOST_PID: pid, RELAY_PILOT_REVISION: commit } = process.env;
  const allowed = ['HOME', 'LANG', 'PATH', 'PWD', 'RELAY_PILOT_HOST_MARKER', 'RELAY_PILOT_HOST_PID', 'RELAY_PILOT_REVISION'];
  need(marker && !existsSync(marker) && pid && !existsSync(`/proc/${pid}`), 'host marker or host process is visible');
  const unexpected = Object.keys(process.env).filter((key) => !allowed.includes(key));
  need(process.env.HOME === '/evidence' && process.env.PWD === '/relay' && unexpected.length === 0, `invalid isolated environment (${unexpected.join(', ') || 'home'})`);
  need(!existsSync('/etc/claude-code') && !existsSync('/home') && !existsSync('/root'), 'host home or Claude managed settings are visible');
  need(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit), 'missing sandbox source revision');
  const token = randomUUID();
  const server = createServer((socket) => socket.end(token));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const received = await new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port, signal: AbortSignal.timeout(2000) });
      let data = '';
      socket.setEncoding('utf8').on('data', (part) => { data += part; });
      socket.once('end', () => resolve(data));
      socket.once('error', reject);
    });
    need(received === token, 'loopback handshake failed');
  } finally { await new Promise((resolve) => server.close(resolve)); }
  const terminalRoot = mkdtempSync('/tmp/relay-pty-'), owner = ownedProcesses({ timeoutMs: 5000 });
  const terminal = privateTmux({ root: terminalRoot, label: 'isolated-preflight', owner, log: () => {} });
  try {
    await terminal.start(quoteCommand(['/bin/sh', '-c', 'echo relay-private-pty; sleep 5']), terminalRoot);
    await terminal.waitFor('private terminal output', async () => (await terminal.pane()).includes('relay-private-pty'), 3000);
  } finally { terminal.close(); owner.close(); }
  return { commit, network: 'loopback-only', mounts: 'restricted', processNamespace: 'private', environment: 'allowlisted', pty: 'verified' };
}

const cases = ['delivery', 'trace-lost', 'competing-guard', 'service-absent', 'service-late', 'subscriber-overrun',
  'sender-restart', 'recipient-cancel', 'recipient-idle', 'recipient-death'];
const unavailable = ['service-absent', 'service-late', 'subscriber-overrun'];

/** @param {string} scenario @param {ReturnType<typeof judgeAddressed>} proof @param {{failure:string|null, cleanupFailures:number, casePassed:boolean}} outcome */
export function pilotVerdict(scenario, proof, { failure, cleanupFailures, casePassed }) {
  const expected = scenario === 'delivery' ? proof.passed
    : scenario === 'trace-lost' ? proof.firstBoundary === 'unknown' && proof.preserved
      : scenario === 'competing-guard' || unavailable.includes(scenario) ? proof.firstBoundary === 'missed' && casePassed
        : ['sender-restart', 'recipient-cancel', 'recipient-idle', 'recipient-death'].includes(scenario) && casePassed;
  const passed = failure === null && cleanupFailures === 0 && expected;
  return { ...proof, passed, deliveryProof: passed && scenario === 'delivery' };
}

/** @param {{output:string, claude?:string, outerMs:number, scenario:string}} opts */
async function run({ output, claude, outerMs, scenario }) {
  const source = await preflight();
  need(cases.includes(scenario), `unknown pilot case: ${scenario}`);
  const root = resolve(output);
  need(!existsSync(root), 'choose a new output directory');
  mkdirSync(root, { mode: 0o700 });
  const start = performance.now();
  const state = join(root, 'state'), work = join(root, 'work'), bin = join(root, 'bin'), evidence = join(root, 'stop');
  for (const dir of [work, bin, evidence]) mkdirSync(dir, { mode: 0o700 });
  const relayPath = join(bin, 'relay');
  const overrun = scenario === 'subscriber-overrun' ? 'if [ "${1-}" = addressed ] && [ "${2-}" = stop ]; then sleep 5; fi\n' : '';
  writeFileSync(relayPath, `#!/bin/sh\n${overrun}exec ${quoteCommand([node, relay])} "$@"\n`, { mode: 0o700 });
  const config = join(root, 'stop.json'), emptyConfig = join(root, 'empty.json');
  const required = { ...optional, name: 'fixture-mandatory', argv: ['fixture-mandatory'] };
  const { purpose: _purpose, ...requiredGuard } = required;
  const stopConfig = { schema: 3, searchPath: [bin, '/usr/bin', '/bin'],
    subscribers: scenario === 'competing-guard' ? [requiredGuard, optional] : [optional] };
  if (scenario === 'competing-guard') {
    writeFileSync(join(bin, 'fixture-mandatory'), `#!/bin/sh
cat >/dev/null
if [ -f ${shellQuote(join(work, 'mandatory-hold'))} ]; then
  mv ${quoteCommand([join(work, 'mandatory-hold'), join(work, 'mandatory-observed')])}
  printf '%s\n' '{"decision":"deny","reason":"Fixture mandatory hold"}'
else
  printf '%s\n' '{"decision":"allow"}'
fi
`, { mode: 0o700 });
  }
  checkBudget(validateSubscribers(stopConfig), budgetFor({ harness: 'claude-code', nativeEvent: 'Stop', outerMs }),
    { harness: 'claude-code', kind: 'turn-end', nativeEvent: 'Stop' });
  write(config, stopConfig);
  write(emptyConfig, empty);
  const log = (/** @type {string} */ line) => writeFileSync(join(root, 'driver.log'), `${Date.now()} ${line}\n`, { flag: 'a', mode: 0o600 });
  const executable = harnessPath(claude);
  const owner = ownedProcesses({ timeoutMs: 120000 });
  const id = randomUUID(), extra = randomUUID();
  const file = (/** @type {string} */ name) => join(work, name);
  const marker = (/** @type {string} */ name) => writeFileSync(file(name), '', { mode: 0o600 });
  const entry = (/** @type {string} */ name) => existsSync(file(name)) ? read(file(name)).entry ?? null : null;
  const wait = (/** @type {string} */ name) => `timeout 60 sh -c 'until test -e "$1"; do sleep 0.1; done' wait ${shellQuote(file(name))}`;
  const call = (/** @type {string[]} */ args) => quoteCommand([relayPath, 'addressed', ...args, '--json']);
  const script = (/** @type {string} */ name, /** @type {string[]} */ lines) => {
    writeFileSync(file(name), `set -eu\n${lines.join('\n')}\n`, { mode: 0o600 }); return file(name);
  };

  const receiverScript = script('receiver.sh', [
    `${call(['get', id])} > ${shellQuote(file('question-read.json'))}`,
    `if ${call(['receive', id, '--revision', 'stale'])} 2> ${shellQuote(file('stale.json'))}; then exit 8; fi`,
    `${call(['receive', id, '--revision', digest('shape=square\n')])} > ${shellQuote(file('received.json'))}`,
    `${call(['answer', '--file', file('answer.json')])} > ${shellQuote(file('answered.tmp'))}`,
    `mv ${quoteCommand([file('answered.tmp'), file('answered.json')])}`,
  ]);
  const senderScript = script('sender.sh', [
    `${call(['submit', '--file', file('question.json')])} > ${shellQuote(file('submitted.tmp'))}`,
    ...(scenario === 'sender-restart' ? [`${call(['submit', '--file', file('extra.json')])} > ${shellQuote(file('extra-submitted.json'))}`] : []),
    `mv ${quoteCommand([file('submitted.tmp'), file('submitted.json')])}`,
    ...(['delivery', 'trace-lost'].includes(scenario) ? [wait('answered.json'),
    `${call(['take', id])} > /dev/null`,
    `touch ${shellQuote(file('output-dropped'))}`,
    wait('service-restarted'),
    `${call(['take', id])} > ${shellQuote(file('replayed.tmp'))}`,
    `mv ${quoteCommand([file('replayed.tmp'), file('replayed.json')])}`] : [wait('sender-release')]),
  ]);
  const holdScript = script('hold.sh', [`touch ${shellQuote(file('paused'))}`, wait('continue')]);
  const project = { project: null, taskId: null, cwd: work };
  const questionBody = { class: 'artifact-review', expiresAt: 0, native: null, supersedes: null,
    artifact: { ref: file('shape.txt'), revision: digest('shape=square\n') },
    items: [{ id: 'correct', type: 'boolean', header: 'Review', prompt: 'Is the recorded shape a square?',
      options: [], allowOther: false, recommended: null, maxLength: null }] };
  writeFileSync(questionBody.artifact.ref, 'shape=square\n', { mode: 0o600 });
  const stateEnv = { HOME: root, RELAY_STATE_DIR: state };
  /** @type {import('../../../src/types.js').StoredEntry[]} */
  const commits = [];
  /** @type {Awaited<ReturnType<typeof startService>>|null} */
  let service = null;
  async function startService() {
    const controller = new AbortController();
    const ready = Promise.withResolvers();
    const running = runServe({ env: { ...stateEnv, RELAY_ADDRESSED_ADMISSION: '1' },
      signal: controller.signal, ready: ready.resolve, log, onCommit: (entry) => {
        if (entry.id === id || entry.id === extra) commits.push(/** @type {import('../../../src/types.js').StoredEntry} */ (entry));
      } });
    running.catch(ready.reject);
    const stop = async () => { controller.abort(); await running; };
    const release = owner.onAbort(() => controller.abort());
    const limit = setTimeout(() => ready.reject(new Error('disposable Relay service did not become ready')), 5000);
    try { await ready.promise; }
    catch (error) { await stop().catch(() => {}); release(); throw error; }
    finally { clearTimeout(limit); }
    return async () => { release(); await stop(); };
  }

  /** @type {Awaited<ReturnType<typeof session>>[]} */
  const sessions = [];
  async function session(/** @type {string} */ label, /** @type {StubReply[]} */ replies, /** @type {string|null} */ resume = null) {
    const dir = join(root, label), home = resume === null ? join(dir, 'home') : join(root, 'sender', 'home');
    const requests = join(dir, 'requests');
    mkdirSync(dir, { mode: 0o700 });
    if (resume === null) seedClaudeHome(home, work);
    const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'].map((event) => {
      const command = quoteCommand([node, self, 'trace', event === 'Stop' ? config : emptyConfig, evidence, String(outerMs), event, label]);
      return [event, [{ hooks: [{ type: 'command', command, timeout: Math.ceil(outerMs / 1000) }] }]];
    }));
    write(join(home, '.claude/settings.json'), { hooks, permissions: claudeFixturePermissions(replies) });
    const stub = await startStubModel({ runDir: dir, replies });
    const release = owner.onAbort(() => { void stub.stop(); });
    const terminal = privateTmux({ root: dir, label, owner, log });
    let closed = false;
    const result = { terminal, requests, close: async () => {
      if (closed) return;
      closed = true; terminal.close(); release(); await stub.stop();
    } };
    sessions.push(result);
    const env = { ...liveEnvironment({ home, port: stub.port, terminal: true,
      path: [bin, dirname(node), '/usr/bin', '/bin'].join(delimiter) }), USER: 'relay-fixture', RELAY_STATE_DIR: state,
      ...(label === 'recipient' && scenario === 'trace-lost' ? { RELAY_PILOT_HIDE_STOP: '1' } : {}) };
    await terminal.start(quoteCommand(['env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), executable,
      '--setting-sources', 'user', '--model', 'claude-haiku-5-5', ...(resume === null ? [] : ['--resume', resume]),
      '--debug', 'hooks', '--debug-file', join(dir, 'native-debug.log')]), work);
    const startupKeys = new Set();
    await terminal.waitFor(`${label} composer and published SessionStart`, async () => {
      const pane = await terminal.pane();
      const key = claudeManualStartupKey(pane);
      if (key !== null && !startupKeys.has(key)) {
        await terminal.keys(key);
        startupKeys.add(key);
      }
      return claudeSessionReady(pane, label, readStops(), (await registry())?.agents ?? {});
    }, 30000);
    return result;
  }
  const readStops = () => readdirSync(evidence).filter((name) => name.endsWith('.start.json')).map((name) => {
    const finished = join(evidence, name.replace('.start.json', '.finish.json'));
    return { ...read(join(evidence, name)), finished: existsSync(finished) ? read(finished) : null };
  });
  const registry = () => readSnapshot({ paths: paths(stateEnv) });
  /** @param {string} verb @param {string} questionId */
  async function recover(verb, questionId) {
    const result = await owner.run(node, [relay, 'addressed', 'recover', verb, questionId, '--json'],
      { cwd: work, env: { ...stateEnv, PATH: '/opt:/usr/bin:/bin' }, timeout: 5000 });
    need(result.code === 0, `fixture local recovery failed: ${verb}`);
    return JSON.parse(result.stdout);
  }
  /** @param {string|null} sessionId @param {number} [since] */
  const natural = (sessionId, since = 0) => readStops().filter((stop) =>
    stop.session === sessionId && stop.event === 'Stop' && stop.retry === false && stop.finished && stop.started >= since)
    .sort((x, y) => x.started - y.started);
  const lateSockets = new Set();
  let lateQuery = false;
  /** @type {import('node:net').Server|null} */
  let late = null;
  /** @type {null|number} */
  let pausedAt = null;
  /** @type {Awaited<ReturnType<typeof session>>|null} */
  let recipient = null;
  /** @type {string|null} */
  let recipientId = null;
  let casePassed = false, failure = null;
  try {
    service = await startService();
    const version = await owner.run(executable, ['--version'], { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: root }, timeout: 10000 });
    need(version.code === 0 && version.stdout.trim().length > 0, 'could not identify Claude Code');
    write(join(root, 'candidate.json'), { source, platform: process.platform, harness: 'claude-code', version: version.stdout.trim(),
      mode: 'interactive', permissionMode, configSha256: digest(readFileSync(config)), launcherSha256: digest(readFileSync(relayPath)),
      nodeVersion: process.version, outerMs, scenario });
    const answerTool = bash(receiverScript, 'Read and answer the addressed question');
    const subsequent = scenario === 'competing-guard' ? [{ text: 'Mandatory stop handled' }, { text: 'Later turn complete' }, answerTool,
      { text: 'Addressed answer saved' }]
      : [answerTool, { text: 'Addressed answer saved' }, { text: 'Later turn complete' }];
    recipient = await session('recipient', [bash(holdScript, 'Hold unrelated work'), { text: 'Unrelated work complete' }, ...subsequent, { error: 400 }]);
    const initial = Object.keys((await registry())?.agents ?? {});
    need(initial.length === 1, 'expected one registered recipient before the sender starts');
    [recipientId] = initial;
    const r = recipient, rId = recipientId;
    await r.terminal.submit('Start the unrelated fixture work.');
    await r.terminal.waitFor('recipient working before submission', () => existsSync(file('paused')), 30000);
    pausedAt = Date.now();
    if (scenario === 'recipient-idle') {
      marker('continue');
      await r.terminal.waitFor('recipient idle before send', () => natural(rId).length > 0, 15000);
    }
    const sender = await session('sender', [bash(senderScript, 'Send the pinned question'), { text: 'Sender finished' }, { error: 400 }]);
    const initialAgents = (await registry())?.agents ?? {};
    const senders = Object.keys(initialAgents).filter((agent) => agent !== rId);
    need(senders.length === 1, 'expected one separate registered sender');
    const [senderId] = senders;
    const from = { kind: 'agent', agentId: senderId }, to = { kind: 'agent', agentId: rId };
    const now = Date.now();
    const question = { schema: 1, id, correlationId: id, kind: 'question', from, to, createdAt: now, context: project,
      body: { ...questionBody, expiresAt: now + 120000 } };
    write(file('question.json'), question);
    if (scenario === 'sender-restart') write(file('extra.json'), { ...question, id: extra, correlationId: extra });
    write(file('answer.json'), { schema: 1, id: randomUUID(), correlationId: id, kind: 'answer', from: to, to: from, createdAt: now, context: project,
      body: { surface: 'cli', answerId: randomUUID(), outcome: 'answered', artifactRevision: questionBody.artifact.revision,
        values: { correct: { type: 'boolean', value: true } } } });
    await sender.terminal.submit('Send the revision-pinned fixture question.');
    await sender.terminal.waitFor('bound sender submitted', () => existsSync(file('submitted.json')), 30000);
    const saved = entry('submitted.json');
    const socket = await connectSocket(join(state, 'serve.sock'), { signal: AbortSignal.timeout(5000) });
    try {
      const outside = { agentId: 'claude-code:fixture-third', process: createProcessOps().handleOf(process.pid) };
      const attempt = await socket.request('agent.get', { actor: outside, id });
      need(!attempt.ok && attempt.error.code === 'NOT_FOUND', 'third party reached addressed content');
      write(file('third-party.json'), { refused: attempt.error.code });
    } finally { socket.close(); await socket.closed; }

    if (unavailable.includes(scenario)) {
      if (scenario !== 'subscriber-overrun') { await service(); service = null; }
      if (scenario === 'service-late') {
        late = createServer((client) => {
          lateSockets.add(client);
          client.once('close', () => lateSockets.delete(client));
          client.once('data', () => { lateQuery = true; });
        });
        const delayed = late;
        await new Promise((resolve, reject) => { delayed.once('error', reject); delayed.listen(join(state, 'serve.sock'), resolve); });
      }
      marker('continue');
      await r.terminal.waitFor('first completed Stop', () => natural(rId, saved.updatedAt).length > 0, 20000);
      const first = natural(rId, saved.updatedAt)[0];
      const diagnostic = scenario === 'service-absent' ? /UNAVAILABLE/ : scenario === 'service-late' ? /DEADLINE/ : /GUARD_FAILED/;
      need(first.finished.reply?.decision === 'allow' && diagnostic.test(first.finished.diagnostic ?? ''), 'optional failure did not allow');
      if (scenario === 'service-late') need(lateQuery, 'the late fixture saw no query');
      if (late) {
        for (const client of lateSockets) client.destroy();
        const delayed = late;
        await new Promise((resolve) => delayed.close(resolve));
        late = null;
      }
      if (!service) service = await startService();
      const pending = (await recover('status', id)).entry;
      casePassed = pending.state === 'pending' && pending.route.addressed.attemptedAt === null
        && pending.route.addressed.receivedAt === null;
    } else if (scenario === 'recipient-cancel' || scenario === 'recipient-idle' || scenario === 'recipient-death') {
      if (scenario === 'recipient-cancel') {
        await r.terminal.keys('Escape');
        await r.terminal.waitFor('native interruption shown', async () => /interrupt|cancelled/i.test(await r.terminal.pane()), 10000);
      }
      if (scenario === 'recipient-death') {
        await r.close();
        let observed = null;
        const expiresAt = Date.now() + 5000;
        do {
          observed = (await recover('status', id)).bindings.recipient;
          if (observed === 'gone') break;
          await delay(150);
        } while (Date.now() < expiresAt);
        write(file('death.json'), { binding: observed });
        need(observed === 'gone', 'recipient death remains unconfirmed');
      }
      await delay(2500);
      casePassed = natural(rId, saved.updatedAt).length === 0
        && !commits.some((e) => e.kind === 'question' && e.route.addressed?.receivedAt !== null);
    } else {
      if (scenario === 'competing-guard') marker('mandatory-hold');
      marker('continue');
      if (scenario === 'competing-guard') {
        await r.terminal.waitFor('mandatory refusal and retry recorded', () =>
          natural(rId, saved.updatedAt).length > 0 && readStops().some((x) => x.session === rId && x.event === 'Stop' && x.retry === true && x.finished), 25000);
        const first = natural(rId, saved.updatedAt)[0];
        const pending = (await recover('status', id)).entry;
        need(first.finished.reply?.reason === 'Fixture mandatory hold' && pending.state === 'pending'
          && pending.route.addressed.attemptedAt !== null && pending.route.addressed.receivedAt === null,
        'mandatory reason or unreceived status lost');
        await r.terminal.submit('Finish another ordinary turn.');
      }
      await r.terminal.waitFor('answered independently', () => existsSync(file('answered.json'))
        || natural(rId, saved.updatedAt).some((stop) => stop.finished.reply?.decision === 'allow'), 35000);
      need(entry('answered.json') && /STALE/.test(readFileSync(file('stale.json'), 'utf8')), 'recipient did not answer at the pinned revision');
      if (scenario === 'sender-restart') {
        await r.terminal.waitFor('recipient retry recorded', () => readStops().some((x) =>
          x.session === rId && x.event === 'Stop' && x.retry === true && x.finished), 15000);
        marker('sender-release');
        await sender.terminal.waitFor('sender safe to exit', () => natural(senderId, saved.updatedAt).length > 0, 15000);
        await sender.terminal.submit('/exit');
        await sender.terminal.waitFor('original sender exited', async () => !(await sender.terminal.alive()), 15000);
        await sender.close();
        const refusalScript = script('resumed.sh', [
          ...['status', 'withdraw', 'take'].map((verb) => {
            const path = shellQuote(file(`resumed-${verb}.txt`));
            return `if ${call([verb, verb === 'take' ? id : extra])} 2> ${path}; then exit 9; fi
grep -q NOT_FOUND ${path}`;
          }),
          `touch ${shellQuote(file('resumed-refused'))}`,
        ]);
        const resumed = await session('sender-resumed', [bash(refusalScript, 'Check reincarnation refusals'), { text: 'Refusals checked' }],
          initialAgents[senderId].sessionId);
        const newBinding = (await registry())?.agents[senderId]?.process;
        need(newBinding && !isDeepStrictEqual(newBinding, initialAgents[senderId].process), 'sender did not resume with a new incarnation');
        await resumed.terminal.submit('Check that the old request remains bound to the original process.');
        await resumed.terminal.waitFor('reincarnated sender refused', () => existsSync(file('resumed-refused')), 15000);
        const before = Date.now();
        await r.terminal.submit('Finish another ordinary turn.');
        await r.terminal.waitFor('later recipient Stop observed', () => natural(rId, before).length > 0, 15000);
        need(natural(rId, before)[0].finished.reply?.decision === 'allow', 'replaced sender still prompted the recipient');
        const pending = await recover('status', extra);
        need(pending.bindings.sender === 'sender replaced' && pending.entry.state === 'pending', 'sender replacement disposition missing');
        const withdrawn = await recover('withdraw', extra);
        need(withdrawn.entry.state === 'withdrawn', 'local recovery could not withdraw the old request');
        const taken = await recover('take', id);
        await service();
        service = await startService();
        const replay = await recover('take', id);
        need(isDeepStrictEqual(taken.entry, replay.entry) && replay.entry.answer.from.agentId === rId
          && replay.entry.route.addressed.consumedBy.kind === 'user', 'local recovery lost attribution or duplicated consumption');
        write(file('local-recovery.json'), { pending: pending.entry.id, taken: replay.entry.id, seq: replay.entry.seq });
        casePassed = true;
      } else if (scenario === 'competing-guard') {
        casePassed = !!entry('received.json') && !!entry('answered.json');
      } else {
        await sender.terminal.waitFor('first take persisted with output discarded', () => existsSync(file('output-dropped')), 30000);
        await service();
        service = await startService();
        marker('service-restarted');
        await sender.terminal.waitFor('original sender replayed the take', () => existsSync(file('replayed.json')), 15000);
        if (scenario === 'delivery') await r.terminal.waitFor('recipient retry Stop recorded', () =>
          readStops().some((stop) => stop.session === rId && stop.event === 'Stop' && stop.retry === true && stop.finished), 15000);
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    const cleanupStarted = performance.now();
    if (late) for (const client of lateSockets) client.destroy();
    const delayed = late;
    const cleaned = await Promise.allSettled([
      ...sessions.map((active) => active.close()), service?.(),
      delayed && new Promise((resolve) => delayed.close(resolve)),
    ]);
    owner.close();
    const cleanupMs = Math.round(performance.now() - cleanupStarted);
    const cleanupFailures = cleaned.filter((result) => result.status === 'rejected').length;
    const requests = [];
    let unreadableRequests = 0;
    if (recipient !== null && existsSync(recipient.requests)) for (const file of readdirSync(recipient.requests)) {
      if (!/-POST_v1_messages(?:_[^.]*)?\.json$/.test(file) || file.includes('_count_tokens')) continue;
      const path = join(recipient.requests, file);
      try {
        const request = read(path);
        if (request?.tools?.length) requests.push({ ...request, at: statSync(path).mtimeMs });
      } catch { unreadableRequests++; }
    }
    const consumes = commits.filter((e) => e.id === id && e.state === 'consumed');
    const verdict = judgeAddressed({ pausedAt: pausedAt ?? Infinity, submitted: entry('submitted.json'), stops: readStops(), requests,
      received: entry('received.json'), answered: entry('answered.json'), consumed: consumes.length === 1 ? consumes[0] : null,
      replayed: entry('replayed.json') });
    const outcome = pilotVerdict(scenario, verdict, { failure, cleanupFailures, casePassed });
    write(join(root, 'verdict.json'), { ...outcome, scenario, failure, cleanupMs, cleanupFailures, unreadableRequests, pausedAt,
      id, revision: questionBody.artifact.revision, durationMs: Math.round(performance.now() - start) });
    if (!outcome.passed) throw new Error(failure ?? `${scenario} did not produce its expected evidence`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'trace') trace(args[0], args[1], args[2], args[3], args[4]);
  else if (mode === 'preflight') {
    try { process.stdout.write(`${JSON.stringify(await preflight())}\n`); }
    catch (error) { process.stderr.write(`${error instanceof Error ? error.message : error}\n`); process.exitCode = 1; }
  } else if (mode === 'run') {
    try {
      const { values } = parseArgs({ args, options: { output: { type: 'string' }, claude: { type: 'string' }, 'outer-ms': { type: 'string', default: '20000' }, case: { type: 'string', default: 'delivery' } } });
      if (!values.output) throw new Error('--output is required');
      await run({ output: values.output, claude: values.claude, outerMs: Number(values['outer-ms']), scenario: values.case });
    } catch (error) { process.stderr.write(`addressed pilot: ${error instanceof Error ? error.message : error}\n`); process.exitCode = 1; }
  } else {
    process.stdout.write(`Usage: node addressed.mjs run --output DIR --claude PATH [--outer-ms N] [--case NAME]\nCases: ${cases.join(', ')}\n`);
    if (mode !== undefined && mode !== '--help') process.exitCode = 2;
  }
}
