// @ts-check
// The one builder of the messages that answer or defer a question.
import { randomUUID } from 'node:crypto';
import { relayError } from '../protocol.js';
import { validateMessage } from './message.js';

/** The surface is the caller's own finding, applied last so a body cannot claim another one.
 * @param {Pick<import("../types.js").PublicQuestionEntry, 'kind'|'id'|'question'>} entry @param {'answer'|'defer'} kind
 * @param {'phone'|'desktop'|'cli'|'terminal'} surface @param {Record<string, unknown>} body
 * @param {{id?: string, now?: number}} [options] @returns {import("../types.js").Message} */
export function replyMessage(entry, kind, surface, body, { id = randomUUID(), now = Date.now() } = {}) {
  if (kind !== 'answer' && kind !== 'defer') throw relayError('INVALID_INPUT', 'a reply is an answer or a defer');
  if (entry.kind !== 'question') throw relayError('NOT_A_QUESTION', 'only a question takes a reply');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw relayError('INVALID_MESSAGE', `invalid ${kind}`);
  return validateMessage({ schema: 1, id, kind, correlationId: entry.id, from: { kind: 'user' }, to: entry.question.from,
    createdAt: now, context: entry.question.context, body: { ...body, surface } });
}
