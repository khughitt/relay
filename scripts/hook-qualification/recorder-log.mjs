// @ts-check
// A selection run directory as the recorder (`selection.mjs record`) leaves it: selection.log, the payload file
// names, and the JSON records beside them. Shared by the Claude Code and Codex selection (selection.mjs) and agy's
// (selection-agy.mjs).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
export const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
export function requireThat(ok, message) { if (!ok) throw new Error(message); }

/** A payload file the recorder wrote: event, entry index, start time and, in the current format, its pid. */
export const PAYLOAD_NAME = /^([A-Za-z][A-Za-z0-9:_]*)-(\d+)-(\d+)(?:-(\d+))?\.json$/;

function nanoseconds(text) {
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(text ?? '');
  if (!match) return null;
  return BigInt(match[1]) * 1000000000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

/** Every line of the recorder log, in order, each marked valid or not. @param {string} runDir */
export function logs(runDir) {
  const text = readFileSync(join(runDir, 'selection.log'), 'utf8');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, ordinal) => {
    const parts = line.split(' ');
    const [side, event, indexText, pidText, what, timestamp] = parts;
    const index = Number(indexText), pid = Number(pidText), timeNs = nanoseconds(timestamp);
    const valid = parts.length === 6 && Boolean(side && event && /^\d+$/.test(indexText ?? '') && /^\d+$/.test(pidText ?? '')
      && Number.isSafeInteger(index) && index >= 0 && Number.isSafeInteger(pid) && pid > 0 && ['start', 'end'].includes(what) && timeNs !== null);
    return { side, event, index, pid, what, timeNs, ordinal, valid };
  });
}
