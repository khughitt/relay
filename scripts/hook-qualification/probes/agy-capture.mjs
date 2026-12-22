// @ts-check
// The capture shim between agy and relay in the agy probes that judge relay's reply:
//
//   agy-capture.mjs LOGDIR EVENT -- ARGV…
//
// It runs ARGV (planHooks's relay command, word for word) with the shim's own stdin and environment, and
// forwards the child's stdout, stderr and exit status unchanged (a child killed by a signal is re-raised
// on the shim), so agy sees what relay replied. LOGDIR is the run directory. Around the child it appends one
// timeline line each to LOGDIR/timeline.jsonl, written with a single append so the stand-in's model lines
// and these interleave in event order:
//
//   { source: 'hook', edge: 'start'|'end', event, conversationId, executionNum, phase, pid, at[, status, signal, record] }
//
// conversationId and executionNum come from agy's native payload (null when absent); phase is the name
// cfg/phases.json gives the digest of the subscriber file ARGV names with --subscribers (null without
// phases). The end line is written, with the record, before the reply is forwarded, so it precedes any
// model request agy makes after reading the reply. The record, LOGDIR/capture/<start ms>-<pid>-<EVENT>.json:
//
//   { event, argv, stdin, stdout, stderr, status, signal, start, end, subscribersSha256, phase }
//
// A missing guard cannot record itself: this record is how the verdict reads what relay answered for it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [logDir, event, separator, ...argv] = process.argv.slice(2);
if (!logDir || !event || separator !== '--' || argv.length === 0) {
  process.stderr.write('usage: agy-capture.mjs LOGDIR EVENT -- ARGV...\n');
  process.exit(2);
}

/** @param {Buffer} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The digest of the subscriber file the relay command names, and the phase that digest belongs to. */
function subscriberFile() {
  const at = argv.indexOf('--subscribers');
  const path = at >= 0 ? argv[at + 1] : undefined;
  if (path === undefined) return { subscribersSha256: null, phase: null };
  let digest;
  try { digest = sha256(readFileSync(path)); } catch { return { subscribersSha256: null, phase: null }; }
  const phases = join(dirname(path), 'phases.json');
  const phase = existsSync(phases) ? JSON.parse(readFileSync(phases, 'utf8'))[digest] ?? null : null;
  return { subscribersSha256: digest, phase };
}

/** @param {Buffer} input */
function nativeFields(input) {
  let payload = null;
  try { payload = JSON.parse(input.toString('utf8')); } catch {}
  return { conversationId: typeof payload?.conversationId === 'string' ? payload.conversationId : null,
    executionNum: Number.isSafeInteger(payload?.executionNum) ? payload.executionNum : null };
}

const timeline = (/** @type {object} */ line) => appendFileSync(join(logDir, 'timeline.jsonl'), `${JSON.stringify(line)}\n`, { mode: 0o600 });

/** @type {Buffer[]} */
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const stdin = Buffer.concat(input);
const start = Date.now();
const fields = { event, ...nativeFields(stdin) };
const { subscribersSha256, phase } = subscriberFile();
timeline({ source: 'hook', edge: 'start', ...fields, phase, pid: process.pid, at: start });

const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
/** @type {NodeJS.Signals[]} */
const forwarded = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const relay = (/** @type {NodeJS.Signals} */ signal) => { child.kill(signal); };
for (const signal of forwarded) process.on(signal, relay);
/** @type {Buffer[]} */ const out = [];
/** @type {Buffer[]} */ const err = [];
child.stdout.on('data', (chunk) => out.push(chunk));
child.stderr.on('data', (chunk) => err.push(chunk));
child.stdin.on('error', () => {});
child.stdin.end(stdin);
/** @type {{status: number|null, signal: NodeJS.Signals|null}} */
const outcome = await new Promise((resolve) => {
  child.once('error', (error) => { err.push(Buffer.from(`agy-capture: cannot run ${argv[0]}: ${error.message}\n`)); resolve({ status: 127, signal: null }); });
  child.once('close', (status, signal) => resolve({ status, signal }));
});
const end = Date.now();
const stdout = Buffer.concat(out), stderr = Buffer.concat(err);
mkdirSync(join(logDir, 'capture'), { recursive: true, mode: 0o700 });
const record = `${start}-${process.pid}-${event}.json`;
writeFileSync(join(logDir, 'capture', record), `${JSON.stringify({ event, argv, stdin: stdin.toString('utf8'), stdout: stdout.toString('utf8'),
  stderr: stderr.toString('utf8'), status: outcome.status, signal: outcome.signal, start, end, subscribersSha256, phase }, null, 2)}\n`, { mode: 0o600 });
timeline({ source: 'hook', edge: 'end', ...fields, phase, pid: process.pid, at: end, status: outcome.status, signal: outcome.signal, record });

for (const signal of forwarded) process.removeListener(signal, relay);
process.stdout.write(stdout);
process.stderr.write(stderr);
if (outcome.signal) process.kill(process.pid, outcome.signal);
else process.exitCode = outcome.status ?? 1;
