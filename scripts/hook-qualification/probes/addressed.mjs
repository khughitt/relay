// @ts-check
// Addressed delivery pilot. Two ordinary Claude Code sessions use separate stub models,
// one disposable store, and one independently recorded recipient turn boundary.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { paths } from '../../../src/bus/paths.js';
import { readSnapshot } from '../../../src/bus/transaction.js';
import { checkBudget, budgetFor, validateSubscribers } from '../../../src/subscribers.js';
import { runServe } from '../../../src/serve/serve.js';
import { checkoutIdentity, interfaces } from './cli.mjs';
import { harnessPath, liveEnvironment, ownedProcesses, privateTmux, seedClaudeHome, shellQuote, startStubModel } from '../live.mjs';

const self = fileURLToPath(import.meta.url);
const checkout = resolve(dirname(self), '../../..');
const relay = join(checkout, 'bin', 'relay.js');
const node = process.execPath;
const empty = { schema: 3, searchPath: [], subscribers: [] };
const optional = { name: 'addressed-delivery', purpose: 'addressed-delivery', role: 'guard', kinds: ['turn-end'],
  harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750 };
const digest = (/** @type {string|Buffer} */ bytes) => createHash('sha256').update(bytes).digest('hex');
const read = (/** @type {string} */ file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (/** @type {string} */ file, /** @type {unknown} */ value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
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
  const [first] = stops.filter((stop) => stop.session === actor?.recipient?.agentId && stop.started >= pausedAt)
    .sort((a, b) => a.started - b.started);
  const decision = first?.finished?.reply;
  let firstBoundary = 'unknown';
  if (id && first && first.retry === false && first.started >= submitted.updatedAt && decision) {
    firstBoundary = decision.decision === 'block' && typeof decision.reason === 'string' && decision.reason.includes(id)
      ? (requests.some((request) => request.at >= first.finished.finished && contains(request.messages, decision.reason)) ? 'delivered' : 'unknown') : 'missed';
  }
  const retryAllowed = !!first && stops.some((stop) => stop.session === first.session && stop.started >= first.finished?.finished
    && stop.retry === true && stop.finished?.reply?.decision === 'allow');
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
function trace(/** @type {string} */ config, /** @type {string} */ evidence, /** @type {string} */ outerMs) {
  const raw = readFileSync(0, 'utf8'), payload = JSON.parse(raw), key = join(evidence, randomUUID());
  write(`${key}.start.json`, { session: `claude-code:${payload.session_id}`,
    retry: payload.stop_hook_active ?? null, started: Date.now() });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME, RELAY_STATE_DIR: process.env.RELAY_STATE_DIR };
  const result = spawnSync(node, [relay, 'hook', '--harness', 'claude-code', '--outer-ms', outerMs, '--subscribers', config, 'Stop'],
    { env, input: raw, encoding: 'utf8', timeout: Number(outerMs), maxBuffer: 128 * 1024 });
  let reply = null;
  try { reply = result.stdout?.trim() ? JSON.parse(result.stdout) : result.status === 0 ? { decision: 'allow' } : null; } catch {}
  write(`${key}.finish.json`, { status: result.status, reply, finished: Date.now() });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  process.exitCode = result.status ?? 1;
}

const quoteCommand = (/** @type {string[]} */ words) => words.map(shellQuote).join(' ');
const bash = (/** @type {string} */ script, /** @type {string} */ description) => ({ tool: 'Bash', input: { command: quoteCommand(['/bin/sh', script]), description } });

/** @param {{output:string, claude?:string, outerMs:number}} opts */
async function run({ output, claude, outerMs }) {
  const visible = interfaces();
  need(visible.length === 1 && visible[0] === 'lo', 'use a network namespace with only loopback');
  const source = checkoutIdentity(realpathSync(checkout), ['bin', 'src', 'scripts/hook-qualification', 'package.json']);
  need(!source.dirty, 'run with a clean candidate revision');
  const root = resolve(output);
  need(!existsSync(root), 'choose a new output directory');
  mkdirSync(root, { mode: 0o700 });
  const start = performance.now();
  const state = join(root, 'state'), work = join(root, 'work'), bin = join(root, 'bin'), evidence = join(root, 'stop');
  for (const dir of [work, bin, evidence]) mkdirSync(dir, { mode: 0o700 });
  const relayPath = join(bin, 'relay');
  writeFileSync(relayPath, `#!/bin/sh\nexec ${quoteCommand([node, relay])} "$@"\n`, { mode: 0o700 });
  const config = join(root, 'stop.json'), emptyConfig = join(root, 'empty.json');
  const stopConfig = { schema: 3, searchPath: [bin, '/usr/bin', '/bin'], subscribers: [optional] };
  checkBudget(validateSubscribers(stopConfig), budgetFor({ harness: 'claude-code', nativeEvent: 'Stop', outerMs }),
    { harness: 'claude-code', kind: 'turn-end', nativeEvent: 'Stop' });
  write(config, stopConfig);
  write(emptyConfig, empty);
  const log = (/** @type {string} */ line) => writeFileSync(join(root, 'driver.log'), `${Date.now()} ${line}\n`, { flag: 'a', mode: 0o600 });
  const executable = harnessPath(claude);
  const owner = ownedProcesses({ timeoutMs: 120000 });
  const id = randomUUID();
  const file = (/** @type {string} */ name) => join(work, name);
  const marker = (/** @type {string} */ name) => writeFileSync(file(name), '', { mode: 0o600 });
  const wait = (/** @type {string} */ name) => `timeout 60 sh -c 'until test -e "$1"; do sleep 0.1; done' wait ${shellQuote(file(name))}`;
  const call = (/** @type {string[]} */ args) => quoteCommand([relayPath, 'addressed', ...args, '--json']);
  const script = (/** @type {string} */ name, /** @type {string[]} */ lines) => {
    writeFileSync(file(name), `set -eu\n${lines.join('\n')}\n`, { mode: 0o600 }); return file(name);
  };

  const receiverScript = script('receiver.sh', [
    `${call(['get', id])} > ${shellQuote(file('question-read.json'))}`,
    `${call(['receive', id, '--revision', digest('shape=square\n')])} > ${shellQuote(file('received.json'))}`,
    `${call(['answer', '--file', file('answer.json')])} > ${shellQuote(file('answered.tmp'))}`,
    `mv ${quoteCommand([file('answered.tmp'), file('answered.json')])}`,
  ]);
  const senderScript = script('sender.sh', [
    `${call(['submit', '--file', file('question.json')])} > ${shellQuote(file('submitted.tmp'))}`,
    `mv ${quoteCommand([file('submitted.tmp'), file('submitted.json')])}`,
    wait('answered.json'),
    `${call(['take', id])} > /dev/null`,
    `touch ${shellQuote(file('output-dropped'))}`,
    wait('service-restarted'),
    `${call(['take', id])} > ${shellQuote(file('replayed.tmp'))}`,
    `mv ${quoteCommand([file('replayed.tmp'), file('replayed.json')])}`,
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
        if (entry.id === id) commits.push(/** @type {import('../../../src/types.js').StoredEntry} */ (entry));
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
  async function session(/** @type {string} */ label, /** @type {unknown[]} */ replies) {
    const dir = join(root, label), home = join(dir, 'home'), requests = join(dir, 'requests');
    mkdirSync(dir, { mode: 0o700 });
    seedClaudeHome(home, work);
    const hook = (/** @type {string} */ event) => quoteCommand([node, relay, 'hook', '--harness', 'claude-code', '--subscribers', emptyConfig, event]);
    const hooks = Object.fromEntries([
      ['SessionStart', hook('SessionStart')], ['SessionEnd', hook('SessionEnd')],
      ['Stop', quoteCommand([node, self, 'trace', config, evidence, String(outerMs)])],
    ].map(([event, command]) => [event, [{ hooks: [{ type: 'command', command, timeout: Math.ceil(outerMs / 1000) }] }]]));
    write(join(home, '.claude/settings.json'), { hooks, permissions: { allow: ['Bash'] } });
    const stub = await startStubModel({ runDir: dir, replies });
    const release = owner.onAbort(() => { void stub.stop(); });
    const terminal = privateTmux({ root: dir, label, owner, log });
    const result = { terminal, requests, close: async () => { terminal.close(); release(); await stub.stop(); } };
    sessions.push(result);
    const env = { ...liveEnvironment({ home, port: stub.port, terminal: true,
      path: [bin, dirname(node), '/usr/bin', '/bin'].join(delimiter) }), USER: 'relay-fixture', RELAY_STATE_DIR: state };
    await terminal.start(quoteCommand(['env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), executable,
      '--setting-sources', 'user', '--model', 'claude-haiku-5-5', '--debug', 'hooks', '--debug-file', join(dir, 'native-debug.log')]), work);
    await terminal.waitFor(`${label} prompt ready`, async () => (await terminal.pane()).includes('for shortcuts'), 30000);
    return result;
  }
  try {
    service = await startService();
    const version = await owner.run(executable, ['--version'], { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: root }, timeout: 10000 });
    need(version.code === 0 && version.stdout.trim().length > 0, 'could not identify Claude Code');
    write(join(root, 'candidate.json'), { source, platform: process.platform, harness: 'claude-code', version: version.stdout.trim(),
      mode: 'interactive', configSha256: digest(readFileSync(config)), outerMs, network: 'loopback-only' });
    const recipient = await session('recipient', [bash(holdScript, 'Hold unrelated work'), { text: 'Unrelated work complete' },
      bash(receiverScript, 'Read and answer the addressed question'), { text: 'Addressed answer saved' }, { error: 400 }]);
    const registry = () => readSnapshot({ paths: paths(stateEnv) });
    const initial = Object.keys((await registry())?.agents ?? {});
    need(initial.length === 1, 'expected one registered recipient before the sender starts');
    const [recipientId] = initial;
    await recipient.terminal.submit('Start the unrelated fixture work.');
    await recipient.terminal.waitFor('recipient working before submission', () => existsSync(file('paused')), 30000);
    const pausedAt = Date.now();
    const sender = await session('sender', [bash(senderScript, 'Send and collect the pinned question'), { text: 'Answer collected' }, { error: 400 }]);
    const senders = Object.keys((await registry())?.agents ?? {}).filter((agent) => agent !== recipientId);
    need(senders.length === 1, 'expected one separate registered sender');
    const [senderId] = senders;
    const from = { kind: 'agent', agentId: senderId }, to = { kind: 'agent', agentId: recipientId };
    const now = Date.now();
    write(file('question.json'), { schema: 1, id, correlationId: id, kind: 'question', from, to, createdAt: now, context: project,
      body: { ...questionBody, expiresAt: now + 120000 } });
    write(file('answer.json'), { schema: 1, id: randomUUID(), correlationId: id, kind: 'answer', from: to, to: from, createdAt: now, context: project,
      body: { surface: 'cli', answerId: randomUUID(), outcome: 'answered', artifactRevision: questionBody.artifact.revision,
        values: { correct: { type: 'boolean', value: true } } } });
    await sender.terminal.submit('Send the revision-pinned fixture question and collect the answer.');
    await sender.terminal.waitFor('bound sender submitted', () => existsSync(file('submitted.json')), 30000);
    marker('continue');
    await sender.terminal.waitFor('first take persisted with its output dropped', () => existsSync(file('output-dropped')), 45000);
    await service();
    service = await startService();
    marker('service-restarted');
    await sender.terminal.waitFor('original sender replayed the take', () => existsSync(file('replayed.json')), 15000);
    const readStops = () => readdirSync(evidence).filter((name) => name.endsWith('.start.json')).map((name) => {
      const finished = join(evidence, name.replace('.start.json', '.finish.json'));
      return { ...read(join(evidence, name)), finished: existsSync(finished) ? read(finished) : null };
    });
    await recipient.terminal.waitFor('recipient retry Stop recorded', () => readStops().some((stop) =>
      stop.session === recipientId && stop.retry === true && stop.finished), 15000);
    const stops = readStops();
    const requests = readdirSync(recipient.requests).filter((name) => name.endsWith('.json')).map((name) => {
      const path = join(recipient.requests, name);
      return { ...read(path), at: statSync(path).mtimeMs };
    });
    const submitted = read(file('submitted.json')).entry, received = read(file('received.json')).entry;
    const answered = read(file('answered.json')).entry, replayed = read(file('replayed.json')).entry;
    const consumes = commits.filter((entry) => entry.state === 'consumed');
    const verdict = judgeAddressed({ pausedAt, submitted, stops, requests, received, answered,
      consumed: consumes.length === 1 ? consumes[0] : null, replayed });
    write(join(root, 'verdict.json'), { ...verdict, pausedAt, submittedAt: submitted.updatedAt, id, revision: questionBody.artifact.revision,
      durationMs: Math.round(performance.now() - start) });
    need(verdict.passed, 'independent delivery proof did not pass');
  } finally {
    for (const active of sessions) await active.close();
    owner.close();
    await service?.();
    log(`cleanup complete after ${Math.round(performance.now() - start)} ms`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'trace') trace(args[0], args[1], args[2]);
  else if (mode === 'run') {
    try {
      const { values } = parseArgs({ args, options: { output: { type: 'string' }, claude: { type: 'string' }, 'outer-ms': { type: 'string', default: '20000' } } });
      if (!values.output) throw new Error('--output is required');
      await run({ output: values.output, claude: values.claude, outerMs: Number(values['outer-ms']) });
    } catch (error) { process.stderr.write(`addressed pilot: ${error instanceof Error ? error.message : error}\n`); process.exitCode = 1; }
  } else {
    process.stdout.write('Usage: node addressed.mjs run --output DIR [--claude PATH] [--outer-ms N]\n');
    if (mode !== undefined && mode !== '--help') process.exitCode = 2;
  }
}
