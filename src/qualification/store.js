// @ts-check
// The host contract store: contract probe observations for later harness versions, the probe's
// attempts, attempt-cap resets and alarms, and the cutovers `relay install --apply` made, kept per
// harness under relay's state directory and never committed to any repository.
import * as fs from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { paths } from '../bus/paths.js';
import { withLock } from '../bus/lock.js';
import { checkPrivate, ensurePrivateDir } from '../bus/store.js';
import { parseContractBlock } from '../install/qualification.js';
import { relayError } from '../protocol.js';

/** The harnesses the contract store, and the shared observations file, are kept for. */
export const HARNESSES = Object.freeze(['claude-code', 'codex', 'agy']);
const KEYS = ['schema', 'harness', 'observations', 'attempts', 'resets', 'alarms', 'cutovers'];
const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const AT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/;

/** @param {unknown} value @returns {value is Record<string, any>} */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @type {(message: string) => never} */
const invalid = (message) => { throw relayError('INVALID_STORE', `invalid contract store: ${message}`); };
/** @param {unknown} value */
const time = (value) => typeof value === 'string' && AT.test(value) && !Number.isNaN(Date.parse(value));
/** @param {string} harness */
const known = (harness) => { if (!HARNESSES.includes(harness)) throw relayError('INVALID_QUALIFICATION', `invalid qualification: unsupported harness ${JSON.stringify(harness)}`); };

/**
 * Validates a list of stored observations, each `{attempt, at, block}`: the store's entry shape,
 * which the shared observations file reuses. `fail` raises the caller's own error.
 * @param {unknown} list @param {string} harness @param {(message: string) => never} fail
 * @returns {import("../types.js").StoredObservation[]}
 */
export function validateObservations(list, harness, fail) {
  if (!Array.isArray(list)) fail('observations must be an array');
  list.forEach((entry, i) => {
    if (!object(entry) || Object.keys(entry).some((key) => !['attempt', 'at', 'block'].includes(key))) fail(`observations[${i}] must be {attempt, at, block}`);
    if (typeof entry.attempt !== 'string' || !ATTEMPT.test(entry.attempt)) fail(`observations[${i}] attempt must be the run's attempt id`);
    if (!time(entry.at)) fail(`observations[${i}] at must be a UTC time`);
    parseContractBlock(harness, entry.block, `observations[${i}] block`);
  });
  return /** @type {import("../types.js").StoredObservation[]} */ (list);
}

/** The default store for a harness: relay's state directory (RELAY_STATE_DIR or $XDG_STATE_HOME/relay), then qualification/<harness>.json. @param {string} harness @param {NodeJS.ProcessEnv} [env] */
export function storePath(harness, env = process.env) {
  known(harness);
  return join(paths(env).stateDir, 'qualification', `${harness}.json`);
}

/** @param {string} harness @returns {import("../types.js").ContractStore} */
const emptyStore = (harness) => ({ schema: 1, harness, observations: [], attempts: {}, resets: [], alarms: [], cutovers: [] });

/**
 * Validates a whole store. `attempts` and `alarms` belong to the contract probe; here they are
 * only shaped (attempts per version and mode, alarms as objects). `resets` records each lifted
 * attempt cap with the authority that lifted it.
 * @param {unknown} value @param {string} harness @returns {import("../types.js").ContractStore}
 */
export function validateStore(value, harness) {
  known(harness);
  if (!object(value) || value.schema !== 1) invalid('expected schema 1');
  const extra = Object.keys(value).find((key) => !KEYS.includes(key));
  if (extra !== undefined) invalid(`unexpected field ${JSON.stringify(extra)}`);
  if (value.harness !== harness) invalid(`the store is for ${JSON.stringify(value.harness)}, not ${harness}`);
  validateObservations(value.observations, harness, invalid);
  if (!object(value.attempts) || Object.values(value.attempts).some((modes) => !object(modes)
    || Object.values(modes).some((list) => !Array.isArray(list) || list.some((attempt) => !object(attempt))))) invalid('attempts must map version to mode to a list of attempts');
  if (!Array.isArray(value.resets)) invalid('resets must be an array');
  value.resets.forEach((entry, i) => {
    if (!object(entry) || Object.keys(entry).some((key) => !['version', 'mode', 'at', 'authority', 'by', 'attempts'].includes(key))) invalid(`resets[${i}] must be {version, mode, at, authority, by, attempts}`);
    for (const key of ['version', 'mode', 'authority', 'by']) if (typeof entry[key] !== 'string' || !entry[key].trim()) invalid(`resets[${i}] ${key} must be a nonempty string`);
    if (!time(entry.at)) invalid(`resets[${i}] at must be a UTC time`);
    if (!Array.isArray(entry.attempts) || entry.attempts.some((id) => typeof id !== 'string' || !ATTEMPT.test(id))) invalid(`resets[${i}] attempts must list the attempt ids it set aside`);
  });
  if (!Array.isArray(value.alarms) || value.alarms.some((alarm) => !object(alarm))) invalid('alarms must be a list of objects');
  if (!Array.isArray(value.cutovers)) invalid('cutovers must be an array');
  value.cutovers.forEach((entry, i) => {
    if (!object(entry) || Object.keys(entry).some((key) => !['target', 'artifact', 'recoveryCommand', 'at'].includes(key))) invalid(`cutovers[${i}] must be {target, artifact, recoveryCommand, at}`);
    for (const key of ['target', 'artifact']) if (typeof entry[key] !== 'string' || !isAbsolute(entry[key])) invalid(`cutovers[${i}] ${key} must be an absolute path`);
    if (typeof entry.recoveryCommand !== 'string' || !entry.recoveryCommand.trim()) invalid(`cutovers[${i}] recoveryCommand must be the frozen command`);
    if (!time(entry.at)) invalid(`cutovers[${i}] at must be a UTC time`);
  });
  return /** @type {import("../types.js").ContractStore} */ (value);
}

/** @param {string} file @param {boolean} directory */
async function privately(file, directory) {
  try { return await checkPrivate(file, directory); }
  catch (cause) { throw relayError('IO_ERROR', `contract store ${file} must be a 0600 file in a 0700 directory owned by this user`, cause); }
}

/**
 * The store at this path, validated; an absent store is empty. The reader hq and install call.
 * @param {string} file @param {string} harness @returns {Promise<import("../types.js").ContractStore>}
 */
export async function readStore(file, harness) {
  known(harness);
  if (!await privately(dirname(file), true) || !await privately(file, false)) return emptyStore(harness);
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (cause) { throw relayError('IO_ERROR', `cannot read contract store ${file}`, cause); }
  let value;
  try { value = JSON.parse(text); } catch (cause) { throw relayError('INVALID_STORE', `invalid contract store: ${file} is not JSON`, cause); }
  return validateStore(value, harness);
}

/** Every contract block the store holds, oldest first: the observations install merges over the committed record. @param {string} file @param {string} harness */
export async function readContractObservations(file, harness) {
  return (await readStore(file, harness)).observations.map((entry) => entry.block);
}

/** Writes the whole store and flushes it, and its directory entry, to disk before returning. @param {string} file @param {import("../types.js").ContractStore} value */
async function writeStore(file, value) {
  await ensurePrivateDir(dirname(file));
  await privately(file, false);
  const temp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temp, file);
  } catch (cause) {
    await fs.rm(temp, { force: true });
    throw relayError('IO_ERROR', `cannot write contract store ${file}`, cause);
  }
  const directory = await fs.open(dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** @param {unknown[]} before @param {unknown[]} after @param {string} what */
function appendOnly(before, after, what) {
  if (after.length < before.length || before.some((entry, i) => !isDeepStrictEqual(entry, after[i]))) invalid(`${what} are append-only: an existing entry was changed or removed`);
}

/**
 * Reads, changes and writes the store under its lock: the primitive every writer uses (the
 * contract probe for its attempts and alarms). `mutate` receives a private copy and returns the
 * next store; observations, resets and cutovers may only be appended to. The write is flushed before the
 * lock is released.
 * @param {string} file @param {string} harness @param {(store: import("../types.js").ContractStore) => import("../types.js").ContractStore} mutate
 * @param {Parameters<typeof withLock>[2]} [lockOptions] @returns {Promise<import("../types.js").ContractStore>}
 */
export async function updateStore(file, harness, mutate, lockOptions) {
  known(harness);
  await ensurePrivateDir(dirname(file));
  const { value } = await withLock(`${file}.lock`, async () => {
    const current = await readStore(file, harness);
    const next = validateStore(mutate(structuredClone(current)), harness);
    appendOnly(current.observations, next.observations, 'observations');
    appendOnly(current.resets, next.resets, 'resets');
    appendOnly(current.cutovers, next.cutovers, 'cutovers');
    await writeStore(file, next);
    return next;
  }, lockOptions);
  return value;
}

/** Appends one probe run's contract block with its attempt id. @param {string} file @param {string} harness @param {import("../types.js").StoredObservation} observation */
export function appendObservation(file, harness, observation) {
  return updateStore(file, harness, (store) => ({ ...store, observations: [...store.observations, observation] }));
}

/** Appends the cutovers an applied install made, each with its artifact and frozen recovery command. @param {string} file @param {string} harness @param {import("../types.js").Cutover[]} cutovers */
export function recordCutovers(file, harness, cutovers) {
  return updateStore(file, harness, (store) => ({ ...store, cutovers: [...store.cutovers, ...cutovers] }));
}
