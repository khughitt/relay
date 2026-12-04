// @ts-check
import { relayError } from '../interaction/support.js';
import * as claudeCode from './claude-code.js';
import {nativeAnswers as codexAnswers} from '../interaction/codex-contract.js';
import * as codex from './codex.js';

/** @type {Record<string, {EXPIRY_MS:number}>} */
const ROUTES = Object.freeze({ 'claude-code': claudeCode, codex });

/** @param {import("../types.js").QuestionMessage} question */
function routeOf(question) {
  const route = ROUTES[/** @type {string} */ (question.body.native?.harness)];
  if (!route) throw relayError('UNSUPPORTED_ROUTE', 'no answer route for this question');
  return route;
}

/** @param {import("../types.js").QuestionEntry} entry */
export function expectAnswers(entry) {
  routeOf(entry.question);
  const answer=(/** @type {import('../types.js').AnswerMessage} */ (entry.answer)).body;
  if(entry.question.body.native?.harness==='codex') {
    if(!entry.route.connector)throw relayError('UNSUPPORTED_ROUTE','Codex needs connector ownership');
    return codexAnswers(entry.question,answer,entry.route.connector.items);
  }
  return claudeCode.nativeAnswers(entry.question,answer);
}

// The longest a question may wait on its route after createdAt (docs/questions.md, "Claude Code question route").
/** @param {import("../types.js").QuestionMessage} question */
export const expiryLimit = (question) => question.body.native === null ? 7 * 24 * 3600 * 1000 : routeOf(question).EXPIRY_MS;

// docs/questions.md ("Local socket protocol"): an asker's own expiry is lowered to createdAt plus its route's maximum. The clamp
// depends on the message alone, so an identical resend clamps to the stored question and reattaches.
/** @param {import("../types.js").QuestionMessage} message */
export function boundedQuestion(message) {
  const latest = message.createdAt + expiryLimit(message);
  return message.body.expiresAt <= latest ? message : { ...message, body: { ...message.body, expiresAt: latest } };
}
