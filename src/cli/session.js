// @ts-check
// Identity, input and reply handling for the CLI's local socket clients.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { relayError } from '../protocol.js';
import { connectSocket } from '../serve/client.js';
import { LINE_LIMIT } from '../serve/lines.js';

/**
 * @param {import('../types.js').WhoamiResult} who
 * @param {{allowUser: boolean, allowWorker: boolean, harnesses?: readonly string[], command: string}} policy
 * @returns {import('../types.js').Agent|null}
 */
export function resolveActor(who, { allowUser, allowWorker, harnesses, command }) {
  if (who.status === 'unresolved') throw relayError(who.code, who.message);
  if (who.status === 'outside') {
    if (allowUser && !who.nativeSession) return null;
    if (who.nativeSession) throw relayError('NO_SESSION', `${command} cannot run from a process detached from its agent session`);
    throw relayError('NO_SESSION', `${command} must run inside an agent session`);
  }
  if (harnesses && !harnesses.includes(who.harness)) {
    throw relayError('UNSUPPORTED_HARNESS', `${command} supports ${harnesses.join(', ')} sessions, not ${who.harness}`);
  }
  if (!allowWorker && who.agent.scope === 'worker') throw relayError('WORKER_SESSION', `${command} must run from the root session`);
  return who.agent;
}

/** @template T @param {string} socketPath @param {(conn: import('../types.js').Connection) => Promise<T>} fn */
export async function withSocket(socketPath, fn) {
  const conn = await connectSocket(socketPath);
  try { return await fn(conn); } finally { conn.close(); }
}

/** @template T @param {import('../types.js').SocketReply<T>} reply @returns {{ok: true} & T} */
export function unwrapReply(reply) {
  if (!reply.ok) throw Object.assign(relayError(reply.error.code, reply.error.message), { entry: reply.entry });
  return reply;
}

/** @param {NodeJS.ReadableStream} input */
async function readBounded(input) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    const n = Buffer.byteLength(chunk);
    size += n;
    if (size > LINE_LIMIT) throw relayError('INPUT_TOO_LARGE', `input exceeds ${LINE_LIMIT} bytes`);
    if (n > 0) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/** @param {string} file @param {'message'|'question'} label @param {NodeJS.ReadableStream} [stdin] */
export async function readCliInput(file, label, stdin) {
  if (file === '-' && stdin !== undefined) return readBounded(stdin);

  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw relayError('INVALID_INPUT', `${label} file ${JSON.stringify(file)} must be a regular file`);
    return await readBounded(handle.createReadStream({ autoClose: false }));
  } catch (caught) {
    const error = /** @type {NodeJS.ErrnoException} */ (caught);
    if (error.code === 'INPUT_TOO_LARGE' || error.code === 'INVALID_INPUT') throw error;
    throw relayError(error.code, `cannot read ${label} file ${JSON.stringify(file)}`, error);
  } finally { await handle?.close(); }
}

/** @param {string} file @param {string} name what the usage error calls the input @param {NodeJS.ReadableStream} [stdin] @returns {Promise<unknown>} */
export async function readCliJson(file, name, stdin) {
  const content = await readCliInput(file, 'message', stdin);
  try { return JSON.parse(content); }
  catch { throw relayError('USAGE', `${name} must be valid JSON`); }
}

/** @typedef {import('../types.js').QuestionEntry & {answer: import('../types.js').AnswerMessage}} AnsweredEntry */

/** @param {import('../types.js').Failure} error */
export function winningEntry({ code, entry }) {
  return (code === 'ALREADY_ANSWERED' || code === 'ANSWERED') && entry?.kind === 'question' && entry.answer
    ? /** @type {AnsweredEntry} */ (entry) : null;
}

/** @param {AnsweredEntry} entry */
export function formatWinningAnswer(entry) {
  const answer = entry.answer.body;
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const item of entry.question.body.items) {
    const value = answer.values[item.id];
    if (value) values[item.id] = value.type === 'choice'
      ? value.optionIds.map((id) => (/** @type {import('../types.js').Option} */ (item.options.find((option) => option.id === id))).label)
      : value.type === 'boolean' ? value.value : value.text;
  }
  const at = (/** @type {import('../types.js').LogRow} */ (entry.log.find((row) => row.cause === 'answer'))).at;
  return `Winning answer from ${answer.surface} saved at ${new Date(at).toISOString()}: ${answer.outcome} ${JSON.stringify(values)}\n`;
}
