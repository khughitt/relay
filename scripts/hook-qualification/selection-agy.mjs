// @ts-check
// agy's native hook selection: the run directory from hq's file, the conversation driver and the per-conversation
// verdict. Operators and the harness run it through selection.mjs (`--harness agy`, and `record` for the recorder).
//
// agy: `--settings` names a saved copy of hq's rendered agy hooks file, which is read and never written. prepare
// replaces each deployed relay line on SessionStart and Stop with the planned relay line for that event (one per
// event, relay at --relay, default this checkout), records every entry in expected-entries.json, and turns every
// entry, hq's own included, into a recorder, so no host command runs. run drives conversations A and B, one turn each,
// against the Gemini stand-in (probes/agy.mjs): interactive, one agy session in a private tmux server with `/new`
// between them; print, one `agy -p` process per conversation. It records each conversation's driver window and conversationId in conversations.json
// and the binary's { path, sha256, version } in probe.json. It refuses unless only loopback is visible. The agy
// verdict (judgeAgySelection) judges SessionStart and Stop per conversation, never pooled.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { agyGroup, agyHooksFile, relayLines } from './agy-hooks.mjs';
import { AGY_BINDINGS, bindingCases, routeOf } from './hook-settings.mjs';
import { delay, ownedProcesses, privateTmux } from './live.mjs';
import { PAYLOAD_NAME, logs, quote, readJson, requireThat, sha, writeJson } from './recorder-log.mjs';

/** The entry agy runs for every hook: selection.mjs's `record` command, whatever module prepares the file. */
const RECORDER = join(dirname(fileURLToPath(import.meta.url)), 'selection.mjs');

/**
 * The agy binary an agy selection run drove: probe.json's `binary` ({ path, sha256, version }), which Task 7's
 * identity check compares with its pin. A record without an absolute path, a sha256 or a version is refused.
 * @param {string} runDir @returns {{path: string, sha256: string, version: string}}
 */
export function recordedBinary(runDir) {
  const binary = readJson(join(runDir, 'probe.json')).binary;
  requireThat(binary !== null && typeof binary === 'object' && typeof binary.path === 'string' && isAbsolute(binary.path)
    && typeof binary.sha256 === 'string' && /^[0-9a-f]{64}$/.test(binary.sha256) && typeof binary.version === 'string' && /^\d+(?:\.\d+)+/.test(binary.version),
  `${runDir}: probe.json records no agy binary identity`);
  return { path: binary.path, sha256: binary.sha256, version: binary.version };
}

/** The planned relay line for each agy binding event, as the candidate's installer writes it. @param {{planHooks: Function, relayBin: string, subscribersPath: string}} options */
function plannedAgyLines({ planHooks, relayBin, subscribersPath }) {
  const { table } = agyGroup(agyHooksFile({ planHooks, node: process.execPath, relayBin, subscribersPath }));
  return Object.fromEntries(AGY_BINDINGS.map(({ event }) => [event, table[event][0]]));
}

/**
 * The selection file for agy from hq's rendered file: on each binding event every deployed relay line is removed and
 * the planned relay line takes the first one's place (a binding event with none is refused); then every entry, hq's own
 * included, becomes a recorder. Entries are bare commands or matcher groups of them; a binding event takes no matcher.
 * Returns the recorder file text and the expected entries (each entry's original command, the planned relay line for
 * the replaced ones).
 * @param {{text: string, planned: Record<string, {type: string, command: string, timeout?: number}>, recorder: (event: string, index: number) => string}} options
 */
function agySelectionFile({ text, planned, recorder }) {
  const { name, table } = agyGroup(text);
  /** @type {Record<string, any[]>} */
  const rewritten = {};
  /** @type {Record<string, {index: number, matcher: unknown, timeout: unknown, command: string}[]>} */
  const expected = {};
  for (const [event, entries] of Object.entries(table)) {
    requireThat(Array.isArray(entries), `${event}: agy entries must be a list`);
    const binding = Object.hasOwn(planned, event);
    const relays = new Set(binding ? relayLines(table, event).map((line) => line.command) : []);
    if (binding) requireThat(relays.size > 0, `${event}: no deployed relay line in the selection input to replace with the planned one`);
    let replaced = false, index = 0;
    /** @param {any} hook */
    const plain = (hook) => {
      requireThat(hook?.type === 'command' && typeof hook.command === 'string' && Object.keys(hook).every((key) => ['type', 'command', 'timeout'].includes(key)),
        `${event} ${index}: unsupported agy hook options`);
      return hook;
    };
    /** @param {any} hook @param {unknown} matcher */
    const record = (hook, matcher) => {
      const at = index++;
      (expected[event] ??= []).push({ index: at, matcher, timeout: hook.timeout, command: hook.command });
      return { type: 'command', command: recorder(event, at), ...(hook.timeout === undefined ? {} : { timeout: hook.timeout }) };
    };
    /** The entry's hooks with deployed relay lines replaced once by the planned line. @param {any[]} hooks */
    const swap = (hooks) => hooks.flatMap((hook) => {
      if (!relays.has(plain(hook).command)) return [hook];
      if (replaced) return [];
      replaced = true;
      return [planned[event]];
    });
    rewritten[event] = entries.flatMap((entry) => {
      if (Array.isArray(entry?.hooks)) {
        requireThat(!binding, `${event}: agy has no matcher on this event; a matcher group has no place here`);
        const hooks = swap(entry.hooks);
        return hooks.length ? [{ ...entry, hooks: hooks.map((hook) => record(hook, entry.matcher)) }] : [];
      }
      return swap([entry]).map((hook) => record(hook, undefined));
    });
  }
  return { text: `${JSON.stringify({ [name]: { enabled: true, ...rewritten } }, null, 2)}\n`, expected };
}

/**
 * Prepare an agy selection run directory from hq's rendered hooks file, with the candidate's planned relay lines.
 * @param {{settings: string, output: string, side: string, sleep: number, planHooks?: Function, relayBin?: string}} options
 */
export function prepareAgySelection({ settings, output, side, sleep, planHooks, relayBin }) {
  requireThat(['baseline', 'candidate'].includes(side), '--side must be baseline or candidate');
  requireThat(sleep === 0, 'agy selection takes no --sleep');
  requireThat(typeof planHooks === 'function' && typeof relayBin === 'string', 'agy selection needs the candidate\'s planHooks and relay entry');
  const sourceBytes = readFileSync(settings);
  const runDir = resolve(output);
  const planned = plannedAgyLines({ planHooks, relayBin, subscribersPath: join(runDir, 'cfg', 'subscribers.json') });
  const file = agySelectionFile({ text: sourceBytes.toString('utf8'), planned,
    recorder: (event, index) => [process.execPath, RECORDER, 'record', runDir, side, event, index, sleep].map(quote).join(' ') });
  mkdirSync(runDir, { mode: 0o700 });
  for (const dir of ['home/.gemini/config', 'home/.gemini/antigravity-cli', 'work', 'requests', 'payloads', 'state']) mkdirSync(join(runDir, dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir, 'home/.gemini/config/hooks.json'), file.text, { mode: 0o600 });
  writeJson(join(runDir, 'expected-entries.json'), file.expected);
  writeJson(join(runDir, 'probe.json'), { harness: 'agy', side, sleep });
  writeFileSync(join(runDir, 'source.sha256'), `${sha(sourceBytes)}  ${settings}\n`, { mode: 0o600 });
  return { runDir, events: Object.fromEntries(Object.entries(file.expected).map(([event, entries]) => [event, entries.length])) };
}

/**
 * The conversations an agy selection run's driver recorded (conversations.json), in driver order: each
 * `{ label, conversationId, seen, from, to, completed }`, where from and to (ms) bound the driver's window for it,
 * seen lists the conversationIds the recorders saw in that window, and conversationId is the one id seen there or
 * null. The file is written when the session ends, so its absence or a malformed entry is an incomplete run.
 * @param {string} runDir @returns {{label: string, conversationId: string|null, seen: string[], from: number, to: number, completed: boolean}[]}
 */
export function agyConversations(runDir) {
  const file = join(runDir, 'conversations.json');
  requireThat(existsSync(file), `${runDir}: no conversations.json; the agy selection session did not finish`);
  const record = readJson(file);
  const valid = (/** @type {any} */ item) => typeof item?.label === 'string' && (item.conversationId === null || typeof item.conversationId === 'string')
    && Array.isArray(item.seen) && Number.isSafeInteger(item.from) && Number.isSafeInteger(item.to) && item.from <= item.to && typeof item.completed === 'boolean';
  requireThat(record?.schema === 1 && Array.isArray(record.conversations) && record.conversations.every(valid), `${runDir}: conversations.json is incomplete`);
  return record.conversations;
}

const AGY_ROUTES = Object.freeze(['SessionStart', 'Stop']);

/**
 * Judge an agy selection run per conversation, never pooled: for each expected conversation (agyConversations), its
 * SessionStart and its Stop must each fire every selected entry exactly once, every invocation's recorder must start
 * inside the driver window of the conversation its payload names, and no invocation may name a conversation the
 * driver did not expect. A missing dispatch, a duplicate, a cross-conversation entry, a window with no single
 * conversation, a repeated conversation or a turn that did not complete is a failed check (drift through
 * selectionFinding); none of these lines reads as unshown or as another version or mode. An unreadable or incomplete
 * run directory throws. Returns, per route, the report shape judgeRoute gives (case `all`).
 * @param {string} runDir @param {{expected: ReturnType<typeof agyConversations>}} options
 */
export function judgeAgySelection(runDir, { expected }) {
  requireThat(Array.isArray(expected), 'judgeAgySelection needs the expected conversations');
  const probe = readJson(join(runDir, 'probe.json'));
  requireThat(probe.harness === 'agy', `${runDir}: not an agy selection run`);
  const version = recordedBinary(runDir).version;
  const entriesFile = join(runDir, 'expected-entries.json');
  requireThat(existsSync(entriesFile), `${runDir}: no expected-entries.json`);
  const table = readJson(entriesFile);
  const records = existsSync(join(runDir, 'selection.log')) ? logs(runDir) : [];
  const files = readdirSync(join(runDir, 'payloads'));
  /** Run-wide failures: each fails both routes. */
  const common = [];
  if (expected.length !== 2) common.push(`expected two conversations (A, then B); the driver recorded ${expected.length} FAIL`);
  for (const item of expected) {
    if (!item.completed) common.push(`conversation ${item.label}: the driver's turn did not complete FAIL`);
    if (typeof item.conversationId !== 'string') common.push(`conversation ${item.label}: no single conversationId in its window (seen ${JSON.stringify(item.seen)}) FAIL`);
  }
  const ids = expected.map((item) => item.conversationId).filter((id) => typeof id === 'string');
  if (new Set(ids).size !== ids.length) common.push(`conversations ${JSON.stringify(ids)} are not distinct FAIL`);
  for (let at = 1; at < expected.length; at++) if (expected[at].from <= expected[at - 1].to) common.push(`conversation ${expected[at].label}'s window overlaps ${expected[at - 1].label}'s FAIL`);
  for (const record of records) if (!record.valid) common.push(`invalid recorder record at ordinal ${record.ordinal} FAIL`);
  for (const file of files) if (!PAYLOAD_NAME.exec(file)?.[4]) common.push(`payload filename ${file} is not in the recorder's current format FAIL`);
  const ms = (/** @type {bigint} */ ns) => ns / 1000000n;
  /** @type {Record<string, any>} */
  const routes = {};
  for (const event of AGY_ROUTES) {
    const checks = [...common];
    const fail = (/** @type {string} */ text) => checks.push(`${text} FAIL`);
    const entries = table[event];
    requireThat(Array.isArray(entries) && entries.length > 0, `${runDir}: expected entries lack ${event}`);
    const cases = bindingCases(routeOf(event, 'agy'), entries, 'agy');
    requireThat(cases.length === 1 && cases[0].name === 'all', `${runDir}: agy ${event} has the one case all`);
    const indices = entries.map((entry) => entry.index);
    const starts = records.filter((r) => r.valid && r.event === event && r.what === 'start');
    const ends = records.filter((r) => r.valid && r.event === event && r.what === 'end');
    const payloads = files.flatMap((file) => {
      const match = PAYLOAD_NAME.exec(file);
      if (!match || match[4] === undefined || match[1] !== event) return [];
      const path = join(runDir, 'payloads', file);
      return [{ index: Number(match[2]), pid: Number(match[4]), value: readJson(path), bytes: readFileSync(path).byteLength }];
    });
    for (const item of [...starts, ...ends, ...payloads]) if (!indices.includes(item.index)) fail(`${event} index ${item.index} is not an expected entry`);
    for (const payload of payloads) {
      if (!starts.some((start) => start.index === payload.index && start.pid === payload.pid)) fail(`${event} ${payload.index} pid ${payload.pid} payload has no recorder start`);
    }
    /** @type {Map<string, Record<number, number>>} */
    const fired = new Map();
    const invocations = [];
    for (const start of starts) {
      const own = payloads.filter((p) => p.index === start.index && p.pid === start.pid);
      if (own.length !== 1) { fail(`${event} ${start.index} pid ${start.pid} has ${own.length} payloads`); continue; }
      const endCount = ends.filter((end) => end.index === start.index && end.pid === start.pid).length;
      if (endCount !== 1) fail(`${event} ${start.index} pid ${start.pid} has ${endCount} end records`);
      const id = own[0].value?.conversationId;
      if (typeof id !== 'string') { fail(`${event} ${start.index} pid ${start.pid} payload names no conversationId`); continue; }
      const at = Number(ms(/** @type {bigint} */ (start.timeNs)));
      const window = expected.find((item) => item.from <= at && at <= item.to);
      if (!window) fail(`${event} ${start.index} pid ${start.pid} (conversation ${id}) started outside every driver window`);
      else if (window.conversationId !== id) fail(`${event} ${start.index} pid ${start.pid} names conversation ${id} inside conversation ${window.label}'s window`);
      const counts = fired.get(id) ?? fired.set(id, Object.fromEntries(indices.map((index) => [index, 0]))).get(id);
      counts[start.index] = (counts[start.index] ?? 0) + 1;
      invocations.push(own[0]);
    }
    for (const item of expected) {
      if (typeof item.conversationId !== 'string') continue;
      const counts = fired.get(item.conversationId) ?? Object.fromEntries(indices.map((index) => [index, 0]));
      const good = indices.every((index) => counts[index] === 1) && Object.keys(counts).every((index) => indices.includes(Number(index)));
      const line = `${event} conversation ${item.label} (${item.conversationId}) expected ${JSON.stringify(indices)} fired ${JSON.stringify(counts)} case all`;
      if (good) checks.push(`${line} PASS`); else fail(line);
    }
    for (const [id, counts] of fired) {
      if (!expected.some((item) => item.conversationId === id)) fail(`${event} conversation ${id} is not an expected conversation, fired ${JSON.stringify(counts)}`);
    }
    const passed = checks.every((line) => line.endsWith(' PASS'));
    const shapes = invocations.map((payload) => ({ case: 'all', bytes: payload.bytes, keys: Object.keys(payload.value).sort() }));
    routes[event] = { runDir, version, mode: probe.mode ?? null, checks, cases: passed ? ['all'] : [],
      payloads: [...new Map(shapes.map((shape) => [JSON.stringify(shape), shape])).values()] };
  }
  return { ok: AGY_ROUTES.every((event) => routes[event].checks.every((/** @type {string} */ line) => line.endsWith(' PASS'))), routes };
}

/** The agy conversation program's prompts, and the interactive session's turn timing: a turn is complete once a Stop
 * recorder has ended and no recorder line has followed for quietMs; the driver waits limitMs at most. `/new` starts
 * conversation B. */
const AGY_PROGRAM = Object.freeze({ prompts: ['selection conversation A: reply DONE', 'selection conversation B: reply DONE'], newConversation: '/new',
  quietMs: 10000, limitMs: 60000, settleMs: 2000 });

/** The recorder log's lines, or none before any recorder ran. @param {string} runDir */
const recorderLines = (runDir) => existsSync(join(runDir, 'selection.log')) ? logs(runDir) : [];

/**
 * The conversationIds the recorders saw in a driver window, from the payloads whose recorder started in it.
 * @param {string} runDir @param {number} from @param {number} to
 */
function seenIn(runDir, from, to) {
  const inWindow = recorderLines(runDir).filter((r) => r.valid && r.what === 'start' && r.timeNs !== null && r.timeNs >= BigInt(from) * 1000000n && r.timeNs <= BigInt(to) * 1000000n);
  const seen = new Set();
  for (const file of readdirSync(join(runDir, 'payloads'))) {
    const match = PAYLOAD_NAME.exec(file);
    if (!match || !inWindow.some((r) => r.event === match[1] && r.index === Number(match[2]) && r.pid === Number(match[4]))) continue;
    try { const id = readJson(join(runDir, 'payloads', file))?.conversationId; seen.add(typeof id === 'string' ? id : `<${typeof id}>`); } catch { seen.add('<unreadable>'); }
  }
  return [...seen].sort();
}

/**
 * Drive one agy session through the conversation program: conversation A (startup and one turn), then `/new` and
 * conversation B (one turn). Each conversation's window runs from just before its first input to the end of its turn.
 * A turn not complete within the limit ends the program (no further input) and is recorded as not completed; the
 * verdict fails it. conversations.json is written once the session has ended.
 * @param {{runDir: string, terminal: any, command: string, timing: {quietMs: number, limitMs: number, settleMs: number}, log: (message: string) => void}} options
 */
async function driveAgyConversations({ runDir, terminal, command, timing, log }) {
  const turn = async (/** @type {string} */ prompt, /** @type {number} */ from) => {
    await terminal.submit(prompt);
    const started = Date.now();
    while (Date.now() - started < timing.limitMs) {
      const lines = recorderLines(runDir).filter((r) => r.valid && r.timeNs !== null && r.timeNs >= BigInt(from) * 1000000n);
      const last = lines.at(-1);
      if (lines.some((r) => r.event === 'Stop' && r.what === 'end') && last && Date.now() - Number(/** @type {bigint} */ (last.timeNs) / 1000000n) >= timing.quietMs) return true;
      await delay(Math.min(250, timing.quietMs));
    }
    log(`turn "${prompt}" not complete within ${timing.limitMs} ms; sending no further input`);
    return false;
  };
  const conversations = [];
  const fromA = Date.now();
  await terminal.start(command, join(runDir, 'work'));
  await terminal.waitFor('agy pane drawn', async () => /\S/.test(await terminal.pane()), 60000);
  await delay(timing.settleMs);
  await terminal.snapshot('start');
  const doneA = await turn(AGY_PROGRAM.prompts[0], fromA);
  const toA = Date.now();
  conversations.push({ label: 'A', from: fromA, to: toA, completed: doneA });
  await delay(5);
  const fromB = Date.now();
  let doneB = false;
  if (doneA) {
    await terminal.submit(AGY_PROGRAM.newConversation);
    await delay(timing.settleMs);
    await terminal.snapshot('new');
    doneB = await turn(AGY_PROGRAM.prompts[1], fromB);
  }
  conversations.push({ label: 'B', from: fromB, to: Date.now(), completed: doneB });
  await terminal.snapshot('turns');
  await terminal.submit('/quit');
  await terminal.waitFor('session exit', async () => !(await terminal.alive()), 90000);
  return recordConversations(runDir, conversations);
}

/**
 * Writes conversations.json: each driver window with the conversationIds its recorders saw.
 * @param {string} runDir @param {{label: string, from: number, to: number, completed: boolean}[]} conversations
 */
function recordConversations(runDir, conversations) {
  const recorded = conversations.map(({ label, from, to, completed }) => {
    const seen = seenIn(runDir, from, to);
    return { label, conversationId: seen.length === 1 ? seen[0] : null, seen, from, to, completed };
  });
  writeJson(join(runDir, 'conversations.json'), { schema: 1, conversations: recorded });
  return recorded;
}

/**
 * An agy selection run: prepare from hq's saved file, then the conversation program on agy (probes/agy.mjs's prepare: the
 * binary, the scratch home and the Gemini stand-in), as one interactive session in a private tmux server or, in print
 * mode, one `agy -p` process per conversation.
 * probe.json records the binary's { path, sha256, version } and the stand-in. Refuses unless only loopback is visible.
 * @param {{settings: string, output: string, side: string, mode: string, program?: string|null, sleep?: number, harnessBin?: string, relay: string,
 *   hostEnv: Record<string, string|undefined>, harnessExec?: (binary: string) => string[], network?: () => string[], turnTiming?: {quietMs?: number, limitMs?: number}}} options
 */
export async function runAgySelection({ settings, output, side, mode, program = null, sleep = 0, harnessBin, relay, hostEnv, harnessExec, network, turnTiming }) {
  const { interfaces } = await import('./probes/cli.mjs');
  const visible = (network ?? interfaces)();
  requireThat(visible.length === 1 && visible[0] === 'lo', `refusing to run agy: interfaces ${visible.join(', ')} are visible; run under bwrap --unshare-net so only loopback exists`);
  requireThat(['interactive', 'print'].includes(mode), 'agy selection needs --mode interactive or print');
  requireThat(program === null, 'agy selection runs its own conversation program; pass no --program');
  const checkout = resolve(relay), relayBin = join(checkout, 'bin/relay.js');
  requireThat(existsSync(relayBin), `${checkout} is not a relay checkout`);
  const { planHooks } = await import(pathToFileURL(join(checkout, 'src/install/hooks.js')).href);
  const result = prepareAgySelection({ settings: resolve(settings), output, side, sleep, planHooks, relayBin });
  const runDir = result.runDir;
  const agy = await import('./probes/agy.mjs');
  const log = (/** @type {string} */ message) => appendFileSync(join(runDir, 'driver.log'), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  const owner = ownedProcesses({ timeoutMs: 120000 });
  /** @type {any} */
  let session = null, terminal = null;
  try {
    const dirs = { requests: join(runDir, 'requests'), work: join(runDir, 'work'), state: join(runDir, 'state') };
    const definition = { script: () => (/** @type {{main: boolean}} */ request) => ({ text: request.main ? 'DONE' : 'selection title' }) };
    session = await agy.prepare({ root: runDir, dirs, harnessBin, hostEnv, harnessExec, owner, definition, timeline: join(runDir, 'timeline.jsonl'),
      settings: readFileSync(join(runDir, 'home/.gemini/config/hooks.json'), 'utf8') });
    writeJson(join(runDir, 'probe.json'), { harness: 'agy', side, sleep, mode, program: 'conversations', ...session.record });
    log(`agy selection ${side}: binary ${session.record.binary.path} ${session.record.binary.version} sha256 ${session.record.binary.sha256}`);
    if (mode === 'print') {
      // The windows must not touch, so the second process starts a few ms after the first one's exit.
      const turns = await agy.agyPrintTurns({ executable: session.executable, args: session.printArgs, env: session.env, cwd: dirs.work, root: runDir,
        timeline: join(runDir, 'timeline.jsonl'), owner, log, turns: AGY_PROGRAM.prompts.map((prompt) => ({ prompt, settleMs: 5 })) });
      const windows = turns.map(({ from, to }, index) => ({ label: 'AB'[index], from, to, completed: true }));
      return { ...result, binary: session.record.binary, conversations: recordConversations(runDir, windows) };
    }
    terminal = privateTmux({ root: runDir, label: 'relay-selection-agy', owner, log });
    const timing = { quietMs: AGY_PROGRAM.quietMs, limitMs: AGY_PROGRAM.limitMs, settleMs: AGY_PROGRAM.settleMs, ...turnTiming };
    const conversations = await driveAgyConversations({ runDir, terminal, command: session.command, timing, log });
    return { ...result, binary: session.record.binary, conversations };
  } finally {
    if (terminal) { await terminal.snapshot('final').catch(() => {}); terminal.close(); }
    await session?.stop?.().catch((/** @type {unknown} */ error) => log(`model stop: ${error instanceof Error ? error.message : error}`));
    owner.close();
  }
}
