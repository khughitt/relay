// @ts-check
// Mid-turn presenter for a busy Claude Code or Codex session: before its next tool call, reserve each eligible
// notice's push slot and allow with one fixed pointer sentence as context. It never denies or changes the tool call.
import { ADDRESS_BATCH } from '../identity/addressed.js';
import { ALLOW, allow, attemptFromGuard, noticeReason, validNotice } from './addressed-guard.js';

/** @param {any} event */
const midTurn = (event) => (event.harness === 'claude-code' || event.harness === 'codex')
  && event.kind === 'before-tool' && event.nativeEvent === 'PreToolUse';

/** @param {import('node:stream').Readable} stdin @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<import('./addressed-guard.js').PresenterResult>} */
export async function runAddressedContext(stdin, env) {
  const result = await attemptFromGuard(stdin, env, midTurn, { notices: { boundary: 'mid-turn' } });
  if ('done' in result) return result.done;
  const rows = result.response.notices;
  if (!Array.isArray(rows) || rows.length > ADDRESS_BATCH || !rows.every(validNotice)
    || new Set(rows.map((row) => row.id)).size !== rows.length) return allow('INVALID_REPLY');
  return { reply: rows.length ? { decision: 'allow', context: noticeReason(rows) } : ALLOW };
}
