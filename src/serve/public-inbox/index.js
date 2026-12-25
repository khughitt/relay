// @ts-check
// The public inbox protocol: what a consumer outside relay may rely on over the service's socket.
export { connectInbox } from './client.js';
export { INBOX_PROTOCOLS, MESSAGE_SCHEMA, negotiate } from './protocol.js';
