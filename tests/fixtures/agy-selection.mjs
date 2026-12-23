// Recorded-shape agy selection runs for the selection and decode tests: an hq-shaped agy hooks file, payloads
// shaped like agy 1.4.12's recorded ones (tests/fixtures/agy), and a helper that fires a prepared selection run's
// recorder entries the way agy runs them (each bare command through /bin/sh with the payload on stdin), conversation
// A and then conversation B, and writes the driver's conversations.json. Nothing here runs agy.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'agy');

/** hq's rendered agy hooks file, as a host on relay v0.5.0 and the bridge would hold it. */
export function hqAgyFile({ relay = '/opt/relay-0.5.0/bin/relay.js', node = '/usr/bin/node', subscribers = '/home/u/.config/relay/subscribers.json' } = {}) {
  const relayLine = (/** @type {string} */ event) => `${node} ${relay} hook --harness agy --outer-ms 60000 --subscribers ${subscribers} ${event}`;
  return { hq: { enabled: true,
    SessionStart: [
      { type: 'command', command: '/home/u/.local/bin/lore context --harness agy', timeout: 10 },
      { type: 'command', command: '/home/u/.local/bin/mindful session-start' },
      { type: 'command', command: relayLine('SessionStart'), timeout: 61 },
      { type: 'command', command: '/home/u/.local/bin/healing --agy' },
    ],
    Stop: [
      { type: 'command', command: relayLine('Stop'), timeout: 61 },
      { type: 'command', command: '/home/u/.local/bin/agy-hook Stop --guard /home/u/.local/bin/stop-guard' },
      { type: 'command', command: '/home/u/.local/bin/harness-state-refresh agy' },
    ],
    PreToolUse: [{ type: 'command', command: relayLine('PreToolUse'), timeout: 61 }],
  } };
}

/** An agy payload for one event and conversation, from the recorded 1.4.12 payloads. @param {string} event @param {string} conversationId @param {string} home */
export function agyPayload(event, conversationId, home) {
  const text = readFileSync(join(FIXTURES, `${event}.json`), 'utf8').replaceAll('<sandbox-home>', home);
  const recorded = JSON.parse(text), from = recorded.conversationId;
  return JSON.parse(JSON.stringify(recorded).replaceAll(from, conversationId));
}

/** The selection run's recorder commands for one event, in file order. @param {string} runDir @param {string} event */
export function recorderCommands(runDir, event) {
  const file = JSON.parse(readFileSync(join(runDir, 'home/.gemini/config/hooks.json'), 'utf8'));
  const [group] = Object.values(file);
  return (group[event] ?? []).map((/** @type {any} */ entry) => entry.command);
}

const pause = (/** @type {number} */ ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Fires each recorder entry of `event` once with `payload` (`skip` leaves indices out, `twice` fires them again,
 * `payloadFor` gives one index another payload). The recorder's environment is built key by key.
 * @param {string} runDir @param {string} event @param {any} payload
 * @param {{skip?: number[], twice?: number[], payloadFor?: Record<number, any>}} [options]
 */
export function fireAgy(runDir, event, payload, { skip = [], twice = [], payloadFor = {} } = {}) {
  recorderCommands(runDir, event).forEach((command, index) => {
    if (skip.includes(index)) return;
    for (let n = 0; n < (twice.includes(index) ? 2 : 1); n++) {
      const result = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(payloadFor[index] ?? payload), encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: join(runDir, 'home'), LANG: 'C.UTF-8' } });
      if (result.status !== 0) throw new Error(`recorder ${event} ${index} failed: ${result.stderr}`);
    }
  });
}

export const CONVERSATION_A = '6f1c2b9e-0a4d-4c5e-9b7a-1d2e3f4a5b6c';
export const CONVERSATION_B = 'a7e8d9c0-1b2a-4f3e-8d4c-5b6a7f8e9d0c';

/**
 * Drives a prepared agy selection run with recorded-shape payloads: conversation A (SessionStart, Stop), then
 * conversation B, each in its own driver window, and writes conversations.json and probe.json as the driver does.
 * `a` and `b` adjust each conversation's firing: `{ SessionStart?: options, Stop?: options }` for fireAgy.
 * @param {string} runDir @param {{a?: Record<string, any>, b?: Record<string, any>, version?: string, mode?: string, binary?: any, conversations?: (list: any[]) => any[]}} [options]
 */
export function driveAgyRun(runDir, { a = {}, b = {}, version = '1.6.1', mode = 'interactive', binary, conversations = (list) => list } = {}) {
  const home = join(runDir, 'home');
  const windows = [];
  for (const [label, id, adjust] of /** @type {[string, string, Record<string, any>][]} */ ([['A', CONVERSATION_A, a], ['B', CONVERSATION_B, b]])) {
    pause(3);
    const from = Date.now();
    pause(3);
    for (const event of ['SessionStart', 'Stop']) fireAgy(runDir, event, agyPayload(event, id, home), adjust[event]);
    pause(3);
    windows.push({ label, conversationId: id, seen: [id], from, to: Date.now(), completed: true });
  }
  writeFileSync(join(runDir, 'conversations.json'), `${JSON.stringify({ schema: 1, conversations: conversations(windows) }, null, 2)}\n`);
  const probe = JSON.parse(readFileSync(join(runDir, 'probe.json'), 'utf8'));
  writeFileSync(join(runDir, 'probe.json'), `${JSON.stringify({ ...probe, mode, program: 'conversations',
    binary: binary ?? { path: '/opt/agy/agy', sha256: 'a'.repeat(64), version } }, null, 2)}\n`);
  return runDir;
}
