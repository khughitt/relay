// @ts-check
// Addressed delivery pilot. Two ordinary Claude Code sessions use separate stub models,
// one disposable store, and one independently recorded recipient turn boundary.
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { createProcessOps } from '../../../src/bus/proc.js';
import { paths } from '../../../src/bus/paths.js';
import { readSnapshot } from '../../../src/bus/transaction.js';
import { checkBudget, budgetFor, validateSubscribers } from '../../../src/subscribers.js';
import { connectSocket } from '../../../src/serve/client.js';
import { runServe } from '../../../src/serve/serve.js';
import { cases, claudeFixturePermissions, claudeManualStartupKey, claudeSessionReady, donorFaults, donorFlows, faultCodes, hookOuterMs,
  judgeAddressed, judgeDonor, laterRetryFinished, permissionMode, pilotVerdict, seedFamiliar, unavailable, waitsForLaterRetry } from './addressed-judge.mjs';
import { write } from './addressed-trace.mjs';
import { interfaces } from './cli.mjs';
import { SANDBOX } from './donor-bundle.mjs';
import { delay, harnessPath, liveEnvironment, ownedProcesses, privateTmux, seedClaudeHome, shellQuote, startStubModel } from '../live.mjs';

const self = fileURLToPath(import.meta.url);
const checkout = resolve(dirname(self), '../../..');
const relay = join(checkout, 'bin', 'relay.js');
const node = process.execPath;
const trace = join(dirname(self), 'addressed-trace.mjs');
const empty = { schema: 3, searchPath: [], subscribers: [] };
const optional = { name: 'addressed-delivery', purpose: 'addressed-delivery', role: 'guard', kinds: ['turn-end'],
  harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750 };
const digest = (/** @type {string|Buffer} */ bytes) => createHash('sha256').update(bytes).digest('hex');
const read = (/** @type {string} */ file) => JSON.parse(readFileSync(file, 'utf8'));
function need(/** @type {unknown} */ ok, /** @type {string} */ message) { if (!ok) throw new Error(message); }

/** @typedef {import('./addressed-judge.mjs').StubReply} StubReply */
const quoteCommand = (/** @type {string[]} */ words) => words.map(shellQuote).join(' ');

/** @param {string} script @param {string} description @returns {StubReply} */
function bash(script, description) {
  need(/^\/[A-Za-z0-9/_-]+\.sh$/u.test(script), 'expected a shell-safe fixture script path');
  return { tool: 'Bash', input: { command: `/bin/sh ${script}`, description } };
}

/**
 * Inside the sandbox, a donor bundle's owner commands are the pinned bytes, read-only at the owner
 * home; the refresh command resolves into the case's own hq clone; the config cannot be changed.
 * @param {{config: string, tasks: string, familiar: string, refresh: string, hostFamiliar: string}} pins
 */
function donorPreflight(pins) {
  const { owners, fixture } = SANDBOX;
  const pinned = (/** @type {string} */ path, /** @type {string} */ sha256, /** @type {string} */ label) => need(existsSync(path) && digest(readFileSync(path)) === sha256, `donor ${label} is not the pinned bytes`);
  pinned(`${owners}/.cargo/bin/tasks`, pins.tasks, 'tasks claim guard');
  pinned(`${owners}/d/familiar/bin/familiar`, pins.familiar, 'familiar launcher');
  pinned(`${fixture}/stop.json`, pins.config, 'config');
  const refresh = realpathSync(`${owners}/.local/bin/harness-state-refresh`);
  need(refresh === `${fixture}/hq/.githooks/harness-state-refresh`, 'donor refresh does not resolve into the case fixture');
  pinned(refresh, pins.refresh, 'refresh command');
  const requireRefusedWrite = (/** @type {string} */ path, probe = appendFileSync) => {
    try {
      probe(path, '');
    } catch (error) {
      const { code } = /** @type {NodeJS.ErrnoException} */ (error);
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return;
      throw new Error(`donor write probe at ${path} failed with ${code ?? 'unknown errno'}`, { cause: error });
    }
    throw new Error(`donor write probe at ${path} unexpectedly succeeded`);
  };
  // An executing inode rejects writable opens on either mount with ETXTBSY.
  requireRefusedWrite(`${owners}/.cargo/bin/tasks`, (path) => accessSync(path, constants.W_OK));
  requireRefusedWrite(`${owners}/.local/bin/shadow`, writeFileSync);
  requireRefusedWrite(`${owners}/d/familiar/package.json`);
  requireRefusedWrite(`${fixture}/stop.json`);
  const probeFile = `${fixture}/.relay-preflight`;
  writeFileSync(probeFile, ''); rmSync(probeFile);
  need(!existsSync(pins.hostFamiliar), 'the host familiar checkout is visible');
  return { owners: 'read-only', config: 'read-only', refresh, fixture: 'writable', host: 'hidden' };
}

async function preflight() {
  const visible = interfaces();
  need(visible.length === 1 && visible[0] === 'lo', 'use a network namespace with only loopback');
  const { RELAY_PILOT_HOST_MARKER: marker, RELAY_PILOT_HOST_PID: pid, RELAY_PILOT_REVISION: commit, RELAY_PILOT_DONOR: donor } = process.env;
  const allowed = ['HOME', 'LANG', 'PATH', 'PWD', 'RELAY_PILOT_HOST_MARKER', 'RELAY_PILOT_HOST_PID', 'RELAY_PILOT_REVISION', ...(donor === undefined ? [] : ['RELAY_PILOT_DONOR'])];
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
  return { commit, network: 'loopback-only', mounts: 'restricted', processNamespace: 'private', environment: 'allowlisted', pty: 'verified',
    ...(donor === undefined ? {} : { donor: donorPreflight(JSON.parse(donor)) }) };
}

/**
 * What every scenario drives once the sender's question is saved: the recipient session, the
 * fixture files, the recorded Stops and the disposable service.
 * @typedef {{id:string, saved:any, r:any, rId:string, marker:(name:string) => void, entry:(name:string) => any,
 *   file:(name:string) => string, natural:(sessionId:string|null, since?:number) => any[], readStops:() => any[],
 *   recover:(verb:string, questionId:string) => Promise<any>, restartService:() => Promise<void>}} Flow
 */

/**
 * The service or the guard fails at the first Stop: the Stop is allowed and the question stays pending.
 * @param {Flow} driven @param {{fault:string, restoreFault:() => Promise<void>}} options
 */
async function runUnavailableFlow({ id, saved, r, rId, marker, natural, recover }, { fault, restoreFault }) {
  marker('continue');
  await r.terminal.waitFor('first completed Stop', () => natural(rId, saved.updatedAt).length > 0, 20000);
  const first = natural(rId, saved.updatedAt)[0];
  need(first.finished.reply?.decision === 'allow'
    && first.finished.diagnostic === `ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop ${faultCodes[fault]}`, 'optional failure did not allow');
  await restoreFault();
  const pending = (await recover('status', id)).entry;
  return pending.state === 'pending' && pending.route.addressed.attemptedAt === null
    && pending.route.addressed.receivedAt === null;
}

/**
 * The recipient is cancelled, already idle or gone: no later Stop boundary and no receipt.
 * @param {Flow} driven @param {{flow:string, commits:any[]}} options
 */
async function runNoBoundaryFlow({ id, saved, r, rId, file, natural, recover }, { flow, commits }) {
  if (flow === 'recipient-cancel') {
    await r.terminal.keys('Escape');
    await r.terminal.waitFor('native interruption shown', async () => /interrupt|cancelled/i.test(await r.terminal.pane()), 10000);
  }
  if (flow === 'recipient-death') {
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
  return natural(rId, saved.updatedAt).length === 0
    && !commits.some((e) => e.kind === 'question' && e.route.addressed?.receivedAt !== null);
}

/** Waits for the recipient to answer on its own, at the pinned revision. @param {Flow} driven */
async function awaitPinnedAnswer({ saved, r, rId, file, entry, natural }) {
  await r.terminal.waitFor('answered independently', () => existsSync(file('answered.json'))
    || natural(rId, saved.updatedAt).some((stop) => stop.finished.reply?.decision === 'allow'), 35000);
  need(entry('answered.json') && /STALE/.test(readFileSync(file('stale.json'), 'utf8')), 'recipient did not answer at the pinned revision');
}

/**
 * A mandatory guard refuses the first Stop; the question is delivered at a later one.
 * @param {Flow} driven
 * @param {{donor:boolean, competingFault:string|undefined, taskId:string|null, restoreFault:() => Promise<void>,
 *   onPendingAfterFault:(pending:any) => void}} options
 */
async function runCompetingGuard(driven, { donor, competingFault, taskId, restoreFault, onPendingAfterFault }) {
  const { id, saved, r, rId, marker, entry, file, natural, readStops, recover } = driven;
  if (!donor) marker('mandatory-hold');
  marker('continue');
  await r.terminal.waitFor('mandatory refusal and retry recorded', () =>
    natural(rId, saved.updatedAt).length > 0 && readStops().some((x) => x.session === rId && x.event === 'Stop' && x.retry === true && x.finished), 25000);
  const first = natural(rId, saved.updatedAt)[0];
  if (competingFault !== undefined) await restoreFault();
  const pending = (await recover('status', id)).entry;
  if (competingFault !== undefined) {
    onPendingAfterFault(pending);
    write(file('pending-after-fault.json'), pending);
  }
  const mandatory = donor ? String(first.finished.reply?.reason ?? '').includes(String(taskId)) : first.finished.reply?.reason === 'Fixture mandatory hold';
  need(mandatory && pending.state === 'pending'
    && (pending.route.addressed.attemptedAt === null) === (competingFault !== undefined)
    && pending.route.addressed.receivedAt === null, 'mandatory reason or unreceived status lost');
  await r.terminal.submit('Finish another ordinary turn.');
  await awaitPinnedAnswer(driven);
  // The donor's retry Stop runs three owner commands: cleanup must not end it mid-hook.
  if (waitsForLaterRetry(donor, competingFault)) await r.terminal.waitFor('later recipient Stop and retry recorded',
    () => laterRetryFinished(readStops(), rId, saved.updatedAt), 30000);
  return !!entry('received.json') && !!entry('answered.json');
}

/**
 * The sender exits and resumes as a new process: the old requests stay bound to the original one,
 * and local recovery withdraws or takes them.
 * @param {Flow} driven
 * @param {{extra:string, sender:any, senderId:string, original:any,
 *   session:(label:string, replies:StubReply[], resume:string) => Promise<any>,
 *   script:(name:string, lines:string[]) => string, call:(args:string[]) => string, registry:() => Promise<any>}} options
 */
async function runSenderRestart(driven, { extra, sender, senderId, original, session, script, call, registry }) {
  const { id, saved, r, rId, marker, file, natural, readStops, recover, restartService } = driven;
  marker('continue');
  await awaitPinnedAnswer(driven);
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
    original.sessionId);
  const newBinding = (await registry())?.agents[senderId]?.process;
  need(newBinding && !isDeepStrictEqual(newBinding, original.process), 'sender did not resume with a new incarnation');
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
  await restartService();
  const replay = await recover('take', id);
  need(isDeepStrictEqual(taken.entry, replay.entry) && replay.entry.answer.from.agentId === rId
    && replay.entry.route.addressed.consumedBy.kind === 'user', 'local recovery lost attribution or duplicated consumption');
  write(file('local-recovery.json'), { pending: pending.entry.id, taken: replay.entry.id, seq: replay.entry.seq });
  return true;
}

/**
 * The delivery and lost-trace cases: the recipient answers, and the sender takes the answer again
 * after a service restart. The judge decides them from the recorded evidence alone.
 * @param {Flow} driven @param {{flow:string, donor:boolean, sender:any}} options
 */
async function runDeliveryFlow(driven, { flow, donor, sender }) {
  const { r, rId, marker, file, readStops, restartService } = driven;
  marker('continue');
  await awaitPinnedAnswer(driven);
  await sender.terminal.waitFor('first take persisted with output discarded', () => existsSync(file('output-dropped')), 30000);
  // The donor's retry Stop runs three owner commands: let it finish before the service restarts,
  // so its addressed guard never meets a stopped service.
  const retried = () => readStops().some((stop) => stop.session === rId && stop.event === 'Stop' && stop.retry === true && stop.finished);
  if (donor) await r.terminal.waitFor('recipient retry Stop recorded before the restart', retried, 30000);
  await restartService();
  marker('service-restarted');
  await sender.terminal.waitFor('original sender replayed the take', () => existsSync(file('replayed.json')), 15000);
  if (flow === 'delivery') await r.terminal.waitFor('recipient retry Stop recorded', retried, 15000);
}

/** @param {{output:string, claude?:string, outerMs:number, scenario:string, donor:{config:string, sha256:string}|null}} opts */
async function run({ output, claude, outerMs, scenario, donor }) {
  const source = await preflight();
  need(cases.includes(scenario), `unknown pilot case: ${scenario}`);
  need((donor !== null) === Object.hasOwn(donorFlows, scenario), 'the donor cases, and only they, run a donor bundle');
  // A donor case runs the existing flow with hq's composition; `scenario` stays the recorded name.
  const flow = donor === null ? scenario : donorFlows[scenario];
  const competingFault = donorFaults.get(scenario);
  const fault = competingFault ?? (unavailable.includes(flow) ? flow : null);
  const root = resolve(output);
  need(!existsSync(root), 'choose a new output directory');
  mkdirSync(root, { mode: 0o700 });
  const start = performance.now();
  const state = join(root, 'state'), work = join(root, 'work'), bin = join(root, 'bin'), evidence = join(root, 'stop');
  for (const dir of [work, bin, evidence]) mkdirSync(dir, { mode: 0o700 });
  const relayPath = join(bin, 'relay'), overrunMarker = join(work, 'optional-overrun');
  const overrun = fault === 'subscriber-overrun'
    ? `if [ "\${1-}" = addressed ] && [ "\${2-}" = stop ] && [ -f ${shellQuote(overrunMarker)} ]; then sleep 5; fi\n` : '';
  writeFileSync(relayPath, `#!/bin/sh\n${overrun}exec ${quoteCommand([node, relay])} "$@"\n`, { mode: 0o700 });
  const config = donor === null ? join(root, 'stop.json') : donor.config, emptyConfig = join(root, 'empty.json');
  const required = { ...optional, name: 'fixture-mandatory', argv: ['fixture-mandatory'] };
  const { purpose: _purpose, ...requiredGuard } = required;
  /** @type {import('../../../src/types.js').Subscribers} */
  let stopConfig;
  let familiarLauncher = '';
  if (donor === null) {
    stopConfig = { schema: 3, searchPath: [bin, '/usr/bin', '/bin'], subscribers: flow === 'competing-guard' ? [requiredGuard, optional] : [optional] };
  } else {
    // The bundle's rendered donor config, unchanged: its digest is pinned and its first search
    // directory is this run's relay launcher.
    const bytes = readFileSync(donor.config);
    need(digest(bytes) === donor.sha256, 'the donor config is not the pinned bytes');
    stopConfig = validateSubscribers(JSON.parse(bytes.toString('utf8')));
    need(stopConfig.searchPath[0] === bin, `the donor config does not search this run's relay launcher (${bin}) first`);
    const familiar = stopConfig.subscribers.find((subscriber) => subscriber.name === 'familiar');
    need(familiar?.argv.length === 3 && familiar.argv[0] === 'env', 'the donor config has no familiar observer launched through env');
    familiarLauncher = /** @type {any} */ (familiar).argv[1];
  }
  if (donor === null && flow === 'competing-guard') {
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
  if (donor === null) write(config, stopConfig);
  write(emptyConfig, empty);
  // The donor's claim guard reads the recipient's own fixture Tasks registry: one registered
  // project with one task, claimed by the recipient's own Bash in the competing case.
  const tasksBin = `${SANDBOX.owners}/.cargo/bin/tasks`, tasksProject = join(root, 'tasks-fixture');
  /** @type {string|null} */
  let taskId = null;
  const tasksEnv = (/** @type {string} */ home) => ({ PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local/state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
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
    ...(flow === 'sender-restart' ? [`${call(['submit', '--file', file('extra.json')])} > ${shellQuote(file('extra-submitted.json'))}`] : []),
    `mv ${quoteCommand([file('submitted.tmp'), file('submitted.json')])}`,
    ...(['delivery', 'trace-lost'].includes(flow) ? [wait('answered.json'),
    `${call(['take', id])} > /dev/null`,
    `touch ${shellQuote(file('output-dropped'))}`,
    wait('service-restarted'),
    `${call(['take', id])} > ${shellQuote(file('replayed.tmp'))}`,
    `mv ${quoteCommand([file('replayed.tmp'), file('replayed.json')])}`] : [wait('sender-release')]),
  ]);
  // The fixture task id exists only once the recipient's home is seeded, so the scripts read it then.
  const fixtureTask = `"$(cat ${shellQuote(file('task-id'))})"`;
  const holdScript = script('hold.sh', [...(donor !== null && flow === 'competing-guard' ? [`${quoteCommand([tasksBin, '-C', tasksProject, 'start'])} ${fixtureTask} > /dev/null`] : []),
    `touch ${shellQuote(file('paused'))}`, wait('continue')]);
  const parkScript = script('park.sh', [`${quoteCommand([tasksBin, '-C', tasksProject, 'park'])} ${fixtureTask} 'Fixture handoff' > /dev/null`]);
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
  /** Seeds the recipient's fixture Tasks registry, project and task before its session starts. @param {string} home */
  async function seedTasks(home) {
    mkdirSync(tasksProject, { mode: 0o700 });
    const tasks = async (/** @type {string[]} */ args) => {
      const r = await owner.run(tasksBin, args, { cwd: tasksProject, env: tasksEnv(home), timeout: 10000 });
      need(r.code === 0, `fixture tasks ${args[0]} failed`);
      return r.stdout;
    };
    need((await owner.run('git', ['init', '--quiet'], { cwd: tasksProject, env: tasksEnv(home), timeout: 10000 })).code === 0, 'fixture tasks project git init failed');
    await tasks(['init', '--prefix', 'fx']);
    taskId = JSON.parse(await tasks(['add', 'Fixture claim', '-p', '2', '--size', 'xs', '--complexity', 'low', '--process', 'direct'])).id;
    need(typeof taskId === 'string' && /^fx-[0-9a-f]{6}$/.test(taskId), 'fixture task id missing');
    writeFileSync(file('task-id'), taskId, { mode: 0o600 });
  }
  async function session(/** @type {string} */ label, /** @type {StubReply[]} */ replies, /** @type {string|null} */ resume = null) {
    const dir = join(root, label), home = resume === null ? join(dir, 'home') : join(root, 'sender', 'home');
    const requests = join(dir, 'requests');
    mkdirSync(dir, { mode: 0o700 });
    if (resume === null) seedClaudeHome(home, work);
    if (donor !== null && resume === null) await seedFamiliar(home, familiarLauncher, owner.run);
    if (donor !== null && label === 'recipient') await seedTasks(home);
    const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'].map((event) => {
      const budget = hookOuterMs(event, outerMs);
      const command = quoteCommand([node, trace, event === 'Stop' ? config : emptyConfig, evidence, String(budget), event, label]);
      return [event, [{ hooks: [{ type: 'command', command, timeout: Math.ceil(budget / 1000) }] }]];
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
      path: [bin, dirname(node), ...(donor === null ? [] : [`${SANDBOX.owners}/.cargo/bin`]), '/usr/bin', '/bin'].join(delimiter) }), USER: 'relay-fixture', RELAY_STATE_DIR: state,
      ...(label === 'recipient' && flow === 'trace-lost' ? { RELAY_PILOT_HIDE_STOP: '1' } : {}) };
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
  let casePassed = false, failure = null, pendingAfterFault = null;
  async function startFault() {
    if (fault === 'subscriber-overrun') {
      marker('optional-overrun');
      return;
    }
    if (fault === null) return;
    await service(); service = null;
    if (fault === 'service-late') {
      late = createServer((client) => {
        lateSockets.add(client);
        client.once('close', () => lateSockets.delete(client));
        client.once('data', () => { lateQuery = true; });
      });
      const delayed = late;
      await new Promise((resolve, reject) => { delayed.once('error', reject); delayed.listen(join(state, 'serve.sock'), resolve); });
    }
  }
  async function restoreFault() {
    if (fault === 'subscriber-overrun') rmSync(overrunMarker);
    if (late) {
      for (const client of lateSockets) client.destroy();
      const delayed = late;
      await new Promise((resolve, reject) => delayed.close((error) => error ? reject(error) : resolve(undefined)));
      late = null;
      need(lateQuery, 'the late fixture saw no query');
    }
    if (!service) service = await startService();
  }
  try {
    service = await startService();
    const version = await owner.run(executable, ['--version'], { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: root }, timeout: 10000 });
    need(version.code === 0 && version.stdout.trim().length > 0, 'could not identify Claude Code');
    write(join(root, 'candidate.json'), { source, platform: process.platform, harness: 'claude-code', version: version.stdout.trim(),
      mode: 'interactive', permissionMode, configSha256: digest(readFileSync(config)), launcherSha256: digest(readFileSync(relayPath)),
      nodeVersion: process.version, outerMs, scenario, ...(donor === null ? {} : { donorConfigSha256: donor.sha256 }) });
    const answerTool = bash(receiverScript, 'Read and answer the addressed question');
    const subsequent = flow === 'competing-guard' ? [{ text: 'Mandatory stop handled' },
      ...(donor === null ? [] : [bash(parkScript, 'Hand off the fixture task')]), { text: 'Later turn complete' }, answerTool,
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
    if (flow === 'recipient-idle') {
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
    if (flow === 'sender-restart') write(file('extra.json'), { ...question, id: extra, correlationId: extra });
    write(file('answer.json'), { schema: 1, id: randomUUID(), correlationId: id, kind: 'answer', from: to, to: from, createdAt: now, context: project,
      body: { surface: 'cli', answerId: randomUUID(), outcome: 'answered', artifactRevision: questionBody.artifact.revision,
        values: { correct: { type: 'boolean', value: true } } } });
    await sender.terminal.submit('Send the revision-pinned fixture question.');
    await sender.terminal.waitFor('bound sender submitted', () => existsSync(file('submitted.json')), 30000);
    const saved = entry('submitted.json');
    if (scenario === 'donor-interrupted') {
      const pending = (await recover('status', id)).entry;
      need(pending.state === 'pending' && pending.seq === saved.seq && pending.route.addressed.attemptedAt === null
        && pending.route.addressed.receivedAt === null, 'interrupted case did not start with an untouched pending request');
      write(file('interrupt-ready.json'), pending);
      await r.terminal.waitFor('sandbox interruption', () => false, 60000);
    }
    const socket = await connectSocket(join(state, 'serve.sock'), { signal: AbortSignal.timeout(5000) });
    try {
      const outside = { agentId: 'claude-code:fixture-third', process: createProcessOps().handleOf(process.pid) };
      const attempt = await socket.request('agent.get', { actor: outside, id });
      need(!attempt.ok && attempt.error.code === 'NOT_FOUND', 'third party reached addressed content');
      write(file('third-party.json'), { refused: attempt.error.code });
    } finally { socket.close(); await socket.closed; }

    await startFault();
    /** @type {Flow} */
    const driven = { id, saved, r, rId, marker, entry, file, natural, readStops, recover,
      restartService: async () => {
        await /** @type {() => Promise<void>} */ (service)();
        service = await startService();
      } };
    if (unavailable.includes(flow)) casePassed = await runUnavailableFlow(driven, { fault: flow, restoreFault });
    else if (flow === 'recipient-cancel' || flow === 'recipient-idle' || flow === 'recipient-death') {
      casePassed = await runNoBoundaryFlow(driven, { flow, commits });
    } else if (flow === 'competing-guard') {
      casePassed = await runCompetingGuard(driven, { donor: donor !== null, competingFault, taskId, restoreFault,
        onPendingAfterFault: (pending) => { pendingAfterFault = pending; } });
    } else if (flow === 'sender-restart') {
      casePassed = await runSenderRestart(driven, { extra, sender, senderId, original: initialAgents[senderId],
        session, script, call, registry });
    } else await runDeliveryFlow(driven, { flow, donor: donor !== null, sender });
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
    const stops = readStops();
    const submitted = entry('submitted.json'), received = entry('received.json'), answered = entry('answered.json');
    const verdict = judgeAddressed({ pausedAt: pausedAt ?? Infinity, submitted, stops, requests,
      received, answered, consumed: consumes.length === 1 ? consumes[0] : null, replayed: entry('replayed.json') });
    const familiarState = join(root, 'recipient', 'home', '.local', 'state', 'familiar', 'sessions.json');
    const donorFacts = donor === null ? null : judgeDonor({ scenario, stops, recipient: recipientId, taskId,
      delivery: { submitted, pending: pendingAfterFault, received, answered, requests, lateQuery },
      refreshRan: existsSync(`${SANDBOX.fixture}/hq/local/harness-state.lock`),
      familiar: existsSync(familiarState) ? (() => { try { return read(familiarState); } catch { return null; } })() : null });
    const outcome = pilotVerdict(scenario, verdict, { failure, cleanupFailures, casePassed, donor: donorFacts });
    write(join(root, 'verdict.json'), { ...outcome, scenario, failure, cleanupMs, cleanupFailures, unreadableRequests, pausedAt,
      id, revision: questionBody.artifact.revision, durationMs: Math.round(performance.now() - start) });
    if (!outcome.passed) throw new Error(failure ?? `${scenario} did not produce its expected evidence`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'preflight') {
    try { process.stdout.write(`${JSON.stringify(await preflight())}\n`); }
    catch (error) { process.stderr.write(`${error instanceof Error ? error.message : error}\n`); process.exitCode = 1; }
  } else if (mode === 'run') {
    try {
      const { values } = parseArgs({ args, options: { output: { type: 'string' }, claude: { type: 'string' }, 'outer-ms': { type: 'string', default: '20000' }, case: { type: 'string', default: 'delivery' },
        donor: { type: 'string' }, 'donor-sha256': { type: 'string' } } });
      if (!values.output) throw new Error('--output is required');
      if ((values.donor === undefined) !== (values['donor-sha256'] === undefined)) throw new Error('--donor needs --donor-sha256');
      await run({ output: values.output, claude: values.claude, outerMs: Number(values['outer-ms']), scenario: values.case,
        donor: values.donor === undefined ? null : { config: values.donor, sha256: String(values['donor-sha256']) } });
    } catch (error) { process.stderr.write(`addressed pilot: ${error instanceof Error ? error.message : error}\n`); process.exitCode = 1; }
  } else {
    process.stdout.write(`Usage: node addressed.mjs run --output DIR --claude PATH [--outer-ms N] [--case NAME]\nCases: ${cases.join(', ')}\n`);
    if (mode !== undefined && mode !== '--help') process.exitCode = 2;
  }
}
