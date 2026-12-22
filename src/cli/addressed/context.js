// @ts-check
// The guard-command form of mid-turn presentation: before a busy session's next tool call, reserve each eligible notice's
// push slot and allow with one fixed pointer sentence as context. It never denies or changes the tool call. `relay hook`
// presents mid-turn itself (src/delivery/mid-turn.js) and does not start this command.
import { noticeReason, validNotices } from '../../interaction/notice-pointer.js';
import { ALLOW, allow, attemptFromGuard } from './guard.js';

/** @param {any} event */
const midTurn = (event) => (event.harness === 'claude-code' || event.harness === 'codex')
  && event.kind === 'before-tool' && event.nativeEvent === 'PreToolUse';

/** @param {import('node:stream').Readable} stdin @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<import('./guard.js').PresenterResult>} */
export async function runAddressedContext(stdin, env) {
  const result = await attemptFromGuard(stdin, env, midTurn, { notices: { boundary: 'mid-turn' } });
  if ('done' in result) return result.done;
  const rows = result.response.notices;
  if (!validNotices(rows)) return allow('INVALID_REPLY');
  return { reply: rows.length ? { decision: 'allow', context: noticeReason(rows) } : ALLOW };
}
