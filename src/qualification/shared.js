// @ts-check
// The shared observations file: the probing host's contract observations for one harness, copied
// from its host store so that every other host's admission can read them once the file syncs. Only
// the host the operator declares in the sibling `probing-hosts.json` writes it.
import * as fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withLock } from '../bus/lock.js';
import { relayError } from '../protocol.js';
import { HARNESSES, validateObservations } from './store.js';

/** The writer declaration's file name, beside the shared observations file it governs. */
export const DECLARATION = 'probing-hosts.json';
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** @param {unknown} value @returns {value is Record<string, any>} */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {string} file @param {unknown} value @param {string} harness @returns {import("../types.js").SharedObservations} */
function validateShared(file, value, harness) {
  /** @type {(message: string) => never} */
  const invalid = (message) => { throw relayError('INVALID_STORE', `invalid shared observations file ${file}: ${message}`); };
  if (!object(value) || value.schema !== 1) invalid('expected schema 1');
  const extra = Object.keys(value).find((key) => !['schema', 'harness', 'observations'].includes(key));
  if (extra !== undefined) invalid(`unexpected field ${JSON.stringify(extra)}`);
  if (value.harness !== harness) invalid(`the file is for ${JSON.stringify(value.harness)}, not ${harness}`);
  const seen = new Set();
  for (const entry of validateObservations(value.observations, harness, invalid)) {
    if (seen.has(entry.attempt)) invalid(`attempt ${JSON.stringify(entry.attempt)} appears twice`);
    seen.add(entry.attempt);
  }
  return /** @type {import("../types.js").SharedObservations} */ (value);
}

/** @param {string} file @param {string} harness @returns {Promise<import("../types.js").SharedObservations>} */
async function readShared(file, harness) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (cause) {
    if (/** @type {NodeJS.ErrnoException} */ (cause).code === 'ENOENT') return { schema: 1, harness, observations: [] };
    throw relayError('IO_ERROR', `cannot read shared observations file ${file}`, cause);
  }
  let value;
  try { value = JSON.parse(text); } catch (cause) { throw relayError('INVALID_STORE', `invalid shared observations file ${file}: not JSON`, cause); }
  return validateShared(file, value, harness);
}

/**
 * Every contract block the shared observations file holds, in file order; an absent file holds
 * none. The reader `relay install --observations` and hq's admission merge before the host store.
 * @param {string} file @param {string} harness @returns {Promise<import("../types.js").ContractBlock[]>}
 */
export async function readSharedObservations(file, harness) {
  if (!HARNESSES.includes(harness)) throw relayError('INVALID_QUALIFICATION', `invalid qualification: unsupported harness ${JSON.stringify(harness)}`);
  return (await readShared(file, harness)).observations.map((entry) => entry.block);
}

/**
 * The operator's writer declaration, validated: `{schema: 1, writers: [{harness, platform, host}]}`.
 * One shared file serves each harness, so a harness names at most one host. A missing or unreadable
 * declaration is `UNDECLARED_WRITER`; an invalid one is `INVALID_DECLARATION`.
 * @param {string} file @returns {Promise<import("../types.js").WriterDeclaration>}
 */
export async function readWriterDeclaration(file) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (cause) { throw relayError('UNDECLARED_WRITER', `no writer is declared: cannot read ${file}; the operator commits it, naming the probing host for each harness`, cause); }
  /** @type {(message: string) => never} */
  const invalid = (message) => { throw relayError('INVALID_DECLARATION', `invalid writer declaration ${file}: ${message}`); };
  let value;
  try { value = JSON.parse(text); } catch { invalid('not JSON'); }
  if (!object(value) || value.schema !== 1) invalid('expected schema 1');
  const extra = Object.keys(value).find((key) => !['schema', 'writers'].includes(key));
  if (extra !== undefined) invalid(`unexpected field ${JSON.stringify(extra)}`);
  if (!Array.isArray(value.writers)) invalid('writers must be an array');
  /** @type {Map<string, Set<string>>} */
  const hosts = new Map();
  value.writers.forEach((writer, i) => {
    if (!object(writer) || Object.keys(writer).sort().join() !== 'harness,host,platform') invalid(`writers[${i}] must be {harness, platform, host}`);
    if (!HARNESSES.includes(writer.harness)) invalid(`writers[${i}] harness ${JSON.stringify(writer.harness)} is not supported`);
    for (const key of ['platform', 'host']) if (typeof writer[key] !== 'string' || !TOKEN.test(writer[key])) invalid(`writers[${i}] ${key} must be a nonempty token`);
    hosts.set(writer.harness, (hosts.get(writer.harness) ?? new Set()).add(writer.host));
  });
  for (const [harness, names] of hosts) {
    if (names.size > 1) invalid(`${harness} names more than one host (${[...names].join(', ')}); one shared file serves each harness, so it has one writer`);
  }
  return /** @type {import("../types.js").WriterDeclaration} */ (value);
}

/** Writes the file through a temporary sibling and a rename, flushing both and the directory. @param {string} file @param {unknown} value */
async function writeShared(file, value) {
  const temp = join(dirname(file), `.${basename(file)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    const handle = await fs.open(temp, 'wx', 0o666);
    try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temp, file);
  } catch (cause) {
    await fs.rm(temp, { force: true });
    throw relayError('IO_ERROR', `cannot write shared observations file ${file}`, cause);
  }
  const directory = await fs.open(dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/**
 * Copies host store observations into the shared file. The sibling declaration is read first, and
 * unless it names this host and platform for the harness the call refuses before the target is
 * read or written, whether or not the target exists. Then, under the host-local `lock`, it appends
 * each observation whose attempt id the file lacks. An attempt already there with other content,
 * or an observation of another platform, refuses. A missing target is created; the declaration is
 * never created or edited.
 * @param {{target: string, harness: string, platform: string, host: string, observations: import("../types.js").StoredObservation[], lock: string}} options
 * @returns {Promise<{added: number, total: number}>}
 */
export async function promoteObservations({ target, harness, platform, host, observations, lock }) {
  const declaration = join(dirname(target), DECLARATION);
  const writer = (await readWriterDeclaration(declaration)).writers.find((entry) => entry.harness === harness);
  if (writer === undefined) throw relayError('UNDECLARED_WRITER', `${declaration} declares no writer for ${harness}`);
  if (writer.host !== host || writer.platform !== platform) {
    throw relayError('NOT_DECLARED_WRITER', `${declaration} declares ${writer.host} (${writer.platform}) as the ${harness} writer, not ${host} (${platform}); only the declared host promotes`);
  }
  const { value } = await withLock(lock, async () => {
    const current = await readShared(target, harness);
    const byAttempt = new Map(current.observations.map((entry) => [entry.attempt, entry]));
    const added = [];
    for (const entry of observations) {
      if (entry.block?.platform !== platform) throw relayError('INVALID_STORE', `observation ${entry.attempt} is for ${entry.block?.platform}, not the declared platform ${platform}`);
      const prior = byAttempt.get(entry.attempt);
      if (prior === undefined) { added.push(entry); byAttempt.set(entry.attempt, entry); }
      else if (!isDeepStrictEqual(prior, entry)) throw relayError('INVALID_STORE', `${target} already holds attempt ${entry.attempt} with different content; the file is append-only`);
    }
    if (!added.length) return { added: 0, total: current.observations.length };
    const next = validateShared(target, { schema: 1, harness, observations: [...current.observations, ...added] }, harness);
    await writeShared(target, next);
    return { added: added.length, total: next.observations.length };
  });
  return value;
}
