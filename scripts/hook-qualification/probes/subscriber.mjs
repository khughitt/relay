// Live-probe programs, one file for both kinds of caller:
//   relay subscriber:  subscriber.mjs LOGDIR observe | guard WORD [SIZE MARKER] | notice SIZE MARKER [FILL] | hang SECONDS
//                      | stopguard first|wake TIMELINE | stopguard exact TIMELINE REASON
//     guard denies when its envelope mentions WORD and allows otherwise, with SIZE characters of context when
//     given; notice returns SIZE characters (JavaScript string length) of context framed by BEGIN-MARKER and
//     END-MARKER, filled with FILL (one UTF-16 unit, default c); hang never replies.
//     stopguard is the agy Stop guard, deciding on the envelope's event.facts executionNum and fullyIdle. Its
//     policy: first denies every Stop at executionNum 0; wake denies only a Stop with fullyIdle true at
//     executionNum 0; both reply with a fresh 8-byte hex ID as `relay addressed get <ID>`. exact denies the
//     Stop at executionNum 0 with REASON and allows the re-fire, so it never denies twice in a turn. Every
//     decision is appended to TIMELINE as { source: 'guard', policy, decision, id, reason, executionNum,
//     fullyIdle, conversationId, at } before the reply, and its record carries the decision as `stopguard`.
//     The mode is one word, so verdict.mjs's records() parses the record name.
//   native hook:       subscriber.mjs LOGDIR native LABEL | sleep LABEL SECONDS | inject LABEL TIMELINE
//     native records the harness's own payload; sleep also holds the hook SECONDS and logs its start and
//     end (epoch milliseconds) to LOGDIR/schedule.jsonl, so two matching hooks show parallel or serial.
//     inject is agy's PreInvocation recorder: each call draws a fresh 8-byte hex ID and the marker
//     RELAY-PROBE-MARKER-LABEL-<ID>, records the payload with { inject: { label, id, marker } }, appends
//     { source: 'native', event, id, marker, payloadFile, at } to TIMELINE, and only then replies with agy's
//     injection shape, { injectSteps: [{ systemMessage: { systemMessage } }] } (as agy 1.5.13 took it, hq-d1dd06),
//     carrying the marker. The append comes first, so timeline order says which model request followed it.
//     The mode is one word, so verdict.mjs's records() parses the record name.
//     The native event name is the payload's hook_event_name (Claude Code, Codex) or hookEventName (agy).
// Every invocation records its input under LOGDIR as <ms>-<pid>-<mode>-<kind>-<event>.json.
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/** The agy Stop guard's policies: whether a Stop at this executionNum and fullyIdle is denied. */
const STOP_POLICIES = Object.freeze({
  first: (/** @type {number|null} */ executionNum) => executionNum === 0,
  wake: (/** @type {number|null} */ executionNum, /** @type {boolean|null} */ fullyIdle) => executionNum === 0 && fullyIdle === true,
  exact: (/** @type {number|null} */ executionNum) => executionNum === 0,
});
/** A fact's value when relay read it as valid, else null. @param {any} fact */
const factValue = (fact) => fact?.status === 'valid' ? fact.value : null;

/**
 * The stopguard decision for one envelope, or an error message for a policy or argument it cannot run.
 * @param {string[]} args POLICY TIMELINE [REASON] @param {any} event the envelope's event
 */
function stopDecision(args, event) {
  const [policy, timeline, exactReason] = args;
  if (!Object.hasOwn(STOP_POLICIES, policy)) return { error: `unknown stopguard policy ${policy}` };
  if (!timeline) return { error: 'stopguard needs a TIMELINE path' };
  if (policy === 'exact' && !exactReason) return { error: 'stopguard exact needs a REASON' };
  const executionNum = factValue(event?.facts?.executionNum), fullyIdle = factValue(event?.facts?.fullyIdle);
  const deny = STOP_POLICIES[/** @type {keyof typeof STOP_POLICIES} */ (policy)](executionNum, fullyIdle);
  const id = deny && policy !== 'exact' ? randomBytes(8).toString('hex') : null;
  const reason = !deny ? null : policy === 'exact' ? exactReason : `relay addressed get ${id}`;
  return { timeline, line: { source: 'guard', policy, decision: deny ? 'deny' : 'allow', id, reason, executionNum, fullyIdle,
    conversationId: factValue(event?.identity)?.sessionId ?? null } };
}

/** SIZE characters of context framed by its marker. @param {string} size @param {string} marker @param {string} [fill] */
const framed = (size, marker, fill = 'c') => {
  const head = `BEGIN-${marker} `, tail = ` END-${marker}`;
  return head + fill.repeat(Math.max(0, Number(size) - head.length - tail.length)) + tail;
};

const [logDir, mode, ...args] = process.argv.slice(2);
const started = Date.now();
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  /** @type {any} */
  let parsed = {};
  try { parsed = JSON.parse(input); } catch {}
  const native = mode === 'native' || mode === 'sleep' || mode === 'inject';
  const kind = native ? args[0] : parsed.event?.kind ?? 'none';
  const event = native ? parsed.hook_event_name ?? parsed.hookEventName ?? 'none' : parsed.event?.nativeEvent ?? 'none';
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const record = join(logDir, `${started}-${process.pid}-${mode}-${kind}-${event}.json`);
  if (mode === 'stopguard') {
    const decided = stopDecision(args, parsed.event);
    if ('error' in decided) {
      writeFileSync(record, input || '{}', { mode: 0o600 });
      process.stderr.write(`probe subscriber: ${decided.error}\n`);
      process.exitCode = 2;
      return;
    }
    const { timeline, line } = decided;
    writeFileSync(record, JSON.stringify({ ...parsed, stopguard: { policy: line.policy, decision: line.decision, id: line.id, reason: line.reason } }), { mode: 0o600 });
    appendFileSync(timeline, `${JSON.stringify({ ...line, at: Date.now() })}\n`, { mode: 0o600 });
    process.stdout.write(JSON.stringify(line.decision === 'deny' ? { decision: 'deny', reason: line.reason } : { decision: 'allow' }));
    return;
  }
  if (mode === 'inject') {
    const [label, timeline] = args;
    if (!timeline) {
      writeFileSync(record, input || '{}', { mode: 0o600 });
      process.stderr.write('probe subscriber: inject needs a LABEL and a TIMELINE path\n');
      process.exitCode = 2;
      return;
    }
    const id = randomBytes(8).toString('hex'), marker = `RELAY-PROBE-MARKER-${label}-${id}`;
    writeFileSync(record, JSON.stringify({ ...parsed, inject: { label, id, marker } }), { mode: 0o600 });
    appendFileSync(timeline, `${JSON.stringify({ source: 'native', event, id, marker, payloadFile: basename(record), at: Date.now() })}\n`, { mode: 0o600 });
    process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: `PreInvocation probe marker ${marker}` } }] }));
    return;
  }
  writeFileSync(record, input || '{}', { mode: 0o600 });
  if (mode === 'guard') {
    const [word, size, marker] = args;
    process.stdout.write(JSON.stringify(input.includes(word) ? { decision: 'deny', reason: `PROBE-DENY ${word} by the probe subscriber` }
      : { decision: 'allow', ...(size === undefined ? {} : { context: framed(size, marker) }) }));
  } else if (mode === 'notice') {
    process.stdout.write(JSON.stringify({ context: framed(args[0], args[1], args[2]) }));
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
