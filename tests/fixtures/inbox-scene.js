import assert from 'node:assert/strict';
import { connectInbox, replyMessage } from 'relay/inbox-client';
import { connectSocket } from '../../src/serve/client.js';
import { HANDLE, questionMessage, uuid } from './interaction.js';
// Scenes for the public inbox boundary suites: the public client of a running service (startServe, or a
// stub socket), questions asked into it through relay's internal client, the replies a phone would send to
// them, and the shape of a refusal.

// A message made now that stays open for an hour: the fixtures' own times lie in the future.
export const lasting = (body = {}) => ({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3_600_000, ...body } });
export async function connect(t, { env }, options = {}) {
  const phone = await connectInbox({ env, ...options });
  t.after(() => phone.close());
  return phone;
}
export async function internal(t, { ready }) {
  const client = await connectSocket(ready.socketPath);
  t.after(() => client.close());
  return client;
}
export async function ask(client, message, route) {
  const reply = await client.request('ask', { message, ...route });
  assert.equal(reply.entry?.state, 'pending', JSON.stringify(reply));
  return reply.entry;
}
export const askDetached = (client, body) => ask(client, questionMessage(lasting({ native: null, ...body })), { waiter: null, handback: false });
// A hook's question, which the inbox takes only while the user is away.
export const askHandback = (client) => ask(client, questionMessage(lasting()), { waiter: HANDLE, handback: true });
export const answerTo = (entry, body = {}, surface = 'phone') => replyMessage(entry, 'answer', surface,
  { answerId: uuid(), outcome: 'answered', artifactRevision: null, values: { q1: { type: 'choice', optionIds: ['o2'] } }, ...body });
export const deferOf = (entry) => replyMessage(entry, 'defer', 'phone', {});
// A refusal carries its entry, which is what sets it apart from a request error or a fault.
export function assertRefused(reply, code, entry, detail = {}) {
  const { reqId, error, ...rest } = reply;
  assert.equal(error?.code, code, JSON.stringify(reply));
  assert.deepEqual(rest, { ok: false, entry, ...detail });
}
