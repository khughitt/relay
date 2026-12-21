// Live-probe programs, one file for both kinds of caller:
//   relay subscriber:  subscriber.mjs LOGDIR observe | guard WORD | notice SIZE MARKER [FILL] | hang SECONDS
//     guard denies when its envelope mentions WORD and allows otherwise; notice returns SIZE characters
//     (JavaScript string length) of context framed by BEGIN-MARKER and END-MARKER, filled with FILL
//     (one UTF-16 unit, default c); hang never replies.
//   native hook:       subscriber.mjs LOGDIR native LABEL | sleep LABEL SECONDS
//     native records the harness's own payload; sleep also holds the hook SECONDS and logs its start and
//     end (epoch milliseconds) to LOGDIR/schedule.jsonl, so two matching hooks show parallel or serial.
//     The native event name is the payload's hook_event_name (Claude Code, Codex) or hookEventName (agy).
// Every invocation records its input under LOGDIR as <ms>-<pid>-<mode>-<kind>-<event>.json.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [logDir, mode, ...args] = process.argv.slice(2);
const started = Date.now();
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  /** @type {any} */
  let parsed = {};
  try { parsed = JSON.parse(input); } catch {}
  const native = mode === 'native' || mode === 'sleep';
  const kind = native ? args[0] : parsed.event?.kind ?? 'none';
  const event = native ? parsed.hook_event_name ?? parsed.hookEventName ?? 'none' : parsed.event?.nativeEvent ?? 'none';
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(logDir, `${started}-${process.pid}-${mode}-${kind}-${event}.json`), input || '{}', { mode: 0o600 });
  if (mode === 'guard') {
    const word = args[0];
    process.stdout.write(JSON.stringify(input.includes(word) ? { decision: 'deny', reason: `PROBE-DENY ${word} by the probe subscriber` } : { decision: 'allow' }));
  } else if (mode === 'notice') {
    const size = Number(args[0]), marker = args[1], fill = args[2] ?? 'c';
    const head = `BEGIN-${marker} `, tail = ` END-${marker}`;
    process.stdout.write(JSON.stringify({ context: head + fill.repeat(Math.max(0, size - head.length - tail.length)) + tail }));
  } else if (mode === 'hang') {
    setTimeout(() => {}, Number(args[0]) * 1000);
  } else if (mode === 'sleep') {
    setTimeout(() => {
      appendFileSync(join(logDir, 'schedule.jsonl'), `${JSON.stringify({ label: args[0], event, pid: process.pid, start: started, end: Date.now() })}\n`, { mode: 0o600 });
    }, Number(args[1]) * 1000);
  } else if (mode !== 'observe' && mode !== 'native') {
    process.stderr.write(`probe subscriber: unknown mode ${mode}\n`);
    process.exitCode = 2;
  }
});
