// @ts-check
// The package's inbox client, exported as relay/inbox-client (docs/api.md, "Inbox client").
import { paths } from '../../bus/paths.js';
import { relayError } from '../../protocol.js';
import { connectSocket } from '../client.js';
import { servePaths } from '../socket-path.js';
import { INBOX_PROTOCOLS } from './protocol.js';

export { INBOX_PROTOCOLS };
export { replyMessage } from '../../interaction/reply.js';

/** @param {unknown} value */
const version = (value) => Number.isSafeInteger(value) && Number(value) > 0;
/** @param {string} reason */
const invalidReply = (reason) => relayError('INVALID_REPLY', `relay serve answered hello with ${reason}`);

/** Connects and negotiates; a caller gets a connection only once hello has succeeded. It starts no service and
 * writes nothing. `signal` closes the connection whenever it aborts.
 * @param {{env?: NodeJS.ProcessEnv, signal?: AbortSignal, protocols?: readonly number[]}} [options]
 * @returns {Promise<import("../../types.js").InboxConnection>} */
export async function connectInbox({ env = process.env, signal, protocols = INBOX_PROTOCOLS } = {}) {
  if (!Array.isArray(protocols) || protocols.length === 0 || !protocols.every((v) => INBOX_PROTOCOLS.includes(v))) {
    throw relayError('INVALID_INPUT', `protocols must be a non-empty subset of ${JSON.stringify(INBOX_PROTOCOLS)}`);
  }
  // A failed negotiation destroys the socket. Ending it would leave it open until the service ended its side.
  const failed = new AbortController();
  const client = await connectSocket(servePaths(paths(env).stateDir).socketPath, { signal: signal ? AbortSignal.any([signal, failed.signal]) : failed.signal });
  try { return inboxConnection(client, await negotiated(client, protocols)); }
  catch (error) { failed.abort(); throw error; }
}

/** @param {import("../../types.js").Connection} client @param {readonly number[]} protocols */
async function negotiated(client, protocols) {
  const reply = await client.request('hello', { protocols });
  if (!reply.ok) {
    const { error, supported } = reply;
    // A relay older than the protocol does not know the operation.
    if (error.code === 'UNKNOWN_OP') throw relayError('UNSUPPORTED_PROTOCOL', 'relay serve predates the public inbox protocol');
    if (error.code !== 'UNSUPPORTED_PROTOCOL') throw invalidReply(`${error.code}: ${error.message}`);
    if (supported === undefined) throw relayError('UNSUPPORTED_PROTOCOL', error.message);
    if (!Array.isArray(supported) || !supported.every(version)) throw invalidReply('a malformed list of supported versions');
    throw Object.assign(relayError('UNSUPPORTED_PROTOCOL', error.message), { supported });
  }
  const { protocol, schema, relay } = reply;
  if (!protocols.includes(protocol)) throw invalidReply('a protocol that was not offered');
  if (!version(schema) || typeof relay !== 'string') throw invalidReply('a malformed schema or relay version');
  return { protocol, schema, relay };
}

/** @param {import("../../types.js").Connection} client @param {{protocol: number, schema: number, relay: string}} hello
 * @returns {import("../../types.js").InboxConnection} */
function inboxConnection(client, hello) {
  let watching = false, inFlight = 0, last = Promise.resolve(); // inFlight counts the watches not yet answered, last ends with them
  return {
    ...hello,
    list: ({ since, states } = {}) => client.request('list', { since, states }),
    get: (id) => client.request('get', { id }),
    watch(since, onEvent) {
      // The replay precedes the reply, so listening starts first. A second watch is the service's to refuse,
      // and its listener must not hear the established one's events. Whether a watch listens therefore depends
      // on how the one before it ended, and one issued while another is in flight waits for that. With none in
      // flight it is sent at once, as every other operation is, so that calls reach the service in their order.
      const take = async () => {
        const stop = watching ? null : client.onPush((push) => { if (push.type === 'entry' || push.type === 'presence') onEvent(push); });
        try {
          const reply = await client.request('watch', { since });
          if (reply.ok) watching = true;
          else stop?.();
          return reply;
        } finally { inFlight -= 1; } // before the caller hears of it, so that its next watch does not wait
      };
      const taken = inFlight++ === 0 ? take() : last.then(take);
      last = taken.then(() => {}, () => {});
      return taken;
    },
    answer: (message) => client.request('answer', { message }),
    defer: (message) => client.request('defer', { message }),
    presence: () => client.request('presence.get'),
    setPresence: (mode) => client.request('presence.set', { mode }),
    closed: client.closed,
    close: () => client.close(),
  };
}
