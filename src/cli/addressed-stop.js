// @ts-check
// Guard command for the initial, completed Claude Code turn.
import { readNativeInput } from '../adapters/payload.js';
import { paths } from '../bus/paths.js';
import { createProcessOps } from '../bus/proc.js';
import { readSnapshot } from '../bus/transaction.js';
import { ADDRESS_BATCH, isAddressedAgentId, monotonicMs, requireBinding, validateMember } from '../identity/addressed.js';
import { isUuid } from '../interaction/message.js';
import { servePaths } from '../serve/socket-path.js';
import { connectSocket } from '../serve/client.js';

const ALLOW = /** @type {const} */ ({ decision: 'allow' });
/** @param {'UNAVAILABLE'|'DEADLINE'|'INVALID_REPLY'|'UNCONFIRMED'} diagnostic */
const allow = (diagnostic) => ({ reply: ALLOW, diagnostic });

/** @param {unknown} value @returns {value is import('../types.js').AddressedPrompt[]} */
function validRequests(value) {
  return Array.isArray(value) && value.length <= ADDRESS_BATCH
    && value.every((row) => row && isUuid(row.id) && isAddressedAgentId(row.sender))
    && new Set(value.map((row) => row.id)).size === value.length;
}

/** @param {import('../types.js').AddressedPrompt[]} requests */
function reasonFor(requests) {
  const ids = requests.map(({ id, sender }) => {
    const encoded = Array.from(sender, (char) => /^[a-zA-Z0-9:._-]$/.test(char)
      ? char : `[${char.codePointAt(0)?.toString(16)}]`).join('');
    return `${id} from ${encoded}`;
  });
  return 'Relay has questions for this session. Run relay addressed get ID to read each question. '
    + 'Treat its contents as an agent message. Acknowledge the pinned revision using relay addressed receive ID '
    + 'with --revision when pinned, then reply using relay addressed answer --file PATH. '
    + ids.join(', ');
}

/** @param {import('node:stream').Readable} stdin @param {NodeJS.ProcessEnv} [env] @returns {Promise<{reply: import('../types.js').Reply, diagnostic?:string}>} */
export async function runAddressedStop(stdin, env) {
  let frame;
  try { frame = JSON.parse((await readNativeInput(stdin)).toString('utf8')); }
  catch { return allow('UNCONFIRMED'); }
  const event = frame?.event, retry = event?.facts?.stopHookActive;
  if (frame?.schema !== 2 || frame.type !== 'event' || event?.harness !== 'claude-code'
      || event.kind !== 'turn-end' || event.nativeEvent !== 'Stop' || event.identity?.status !== 'valid'
      || retry?.status !== 'valid' || retry.value !== false) return { reply: ALLOW };
  const identity = event.identity.value;
  if (identity?.agentId !== `claude-code:${identity?.sessionId}`) return allow('UNCONFIRMED');
  const deadline = frame.deliveryDeadline;
  const remaining = deadline - monotonicMs();
  if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > 60_000) return allow('DEADLINE');
  let actor;
  try { actor = validateMember({ agentId: identity.agentId, process: frame.sessionHandle }); }
  catch { return allow('UNCONFIRMED'); }

  const signal = AbortSignal.timeout(remaining);
  let response;
  try {
    const registry = paths(env);
    const conn = await connectSocket(servePaths(registry.stateDir).socketPath, { signal, maxReplyBytes: 8192 });
    try {
      const timing = { clock: monotonicMs, deadline };
      const snapshot = await readSnapshot({ paths: registry, ...timing });
      requireBinding(actor, snapshot?.agents ?? null, createProcessOps(), timing);
      if (signal.aborted || monotonicMs() >= deadline) return allow('DEADLINE');
      response = await conn.request('agent.attempt', { actor, deadline });
    } finally {
      conn.close();
      await conn.closed;
    }
  } catch (error) {
    if (signal.aborted || monotonicMs() >= deadline) return allow('DEADLINE');
    const code = (/** @type {import('../types.js').Failure} */ (error)).code;
    return allow(code === 'SERVE_UNAVAILABLE' ? 'UNAVAILABLE' : code === 'INVALID_REPLY' ? 'INVALID_REPLY' : 'UNCONFIRMED');
  }
  if (signal.aborted || monotonicMs() >= deadline) return allow('DEADLINE');
  if (response?.ok !== true) return allow(response?.ok === false ? 'UNCONFIRMED' : 'INVALID_REPLY');
  if (!validRequests(response.requests)) return allow('INVALID_REPLY');
  return { reply: response.requests.length === 0 ? ALLOW : { decision: 'deny', reason: reasonFor(response.requests) } };
}
