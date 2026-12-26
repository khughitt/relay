// @ts-check
import { relayError } from '../protocol.js';
import net from 'node:net';
import { lineReader } from './lines.js';
import { checkSocketPath } from './socket-path.js';
// A client of relay serve's local socket: request/response by reqId, everything else a push.
/** @param {string} socketPath @param {{signal?:AbortSignal, maxReplyBytes?:number}} [options] @returns {Promise<ReturnType<typeof wrap>>} */
export function connectSocket(socketPath, { signal, maxReplyBytes = Infinity } = {}) {
  return new Promise((resolve, reject) => {
    checkSocketPath(socketPath); // a throw here rejects before any connect
    // Node connects a socket created with an already-aborted signal after destroying it, and nothing would close it.
    if (signal?.aborted) throw relayError('SERVE_UNAVAILABLE', 'the connection was aborted before it opened', signal.reason);
    const socket = net.createConnection({ path: socketPath, signal });
    socket.once('error', (cause) => reject(relayError('SERVE_UNAVAILABLE', 'relay serve is not running', cause)));
    socket.once('connect', () => { socket.removeAllListeners('error'); resolve(wrap(socket, maxReplyBytes)); });
  });
}
/** @param {import("node:net").Socket} socket @param {number} maxReplyBytes */
function wrap(socket, maxReplyBytes) {
  let next = 1, closed = false;
  /** @type {Error|null} */
  let protocolError = null;
  const invalidReply = () => {
    protocolError = relayError('INVALID_REPLY', 'malformed reply from relay serve');
    socket.destroy();
  };
  /** @type {Map<number, {resolve: (value: unknown) => void, reject: (error: Error) => void}>} */
  const pending = new Map();
  /** @type {Set<(message: import("../types.js").SocketPush) => void>} */
  const pushes = new Set();
  // A socket error is always followed by close, which rejects what is pending.
  socket.on('error', () => {});
  lineReader(socket, (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return invalidReply(); }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return invalidReply();
    if (Object.hasOwn(message, 'reqId')) {
      const waiting = pending.get(message.reqId);
      if (!waiting || typeof message.ok !== 'boolean'
          || (!message.ok && (typeof message.error?.code !== 'string' || typeof message.error?.message !== 'string'))) return invalidReply();
      pending.delete(message.reqId);
      waiting.resolve(message);
      return;
    }
    if (typeof message.type !== 'string') return invalidReply();
    for (const fn of pushes) fn(message);
  }, maxReplyBytes);
  /** @type {Promise<void>} */
  const closedPromise = new Promise((resolve) => socket.once('close', () => {
    closed = true;
    for (const { reject } of pending.values()) reject(protocolError ?? relayError('SERVE_UNAVAILABLE', 'connection to relay serve closed'));
    pending.clear(); resolve();
  }));
  return {
    /** @template {keyof import("../types.js").SocketResponses} K @param {K} op @param {Record<string, unknown>} [fields] @returns {Promise<import("../types.js").SocketReply<import("../types.js").SocketResponses[K]>>} */
    request(op, fields = {}) {
      if (closed) return Promise.reject(relayError('SERVE_UNAVAILABLE', 'connection to relay serve closed'));
      const reqId = next++;
      return new Promise((resolve, reject) => { pending.set(reqId, { resolve: (value) => resolve(/** @type {import("../types.js").SocketReply<import("../types.js").SocketResponses[K]>} */ (value)), reject }); socket.write(`${JSON.stringify({ ...fields, reqId, op })}\n`); });
    },
    /** @param {(message: import("../types.js").SocketPush) => void} fn */
    onPush(fn) { pushes.add(fn); return () => pushes.delete(fn); },
    closed: closedPromise,
    close() { socket.end(); },
  };
}
