// @ts-check
// The addressed question CLI binds each operation to its invoking session.
import { readFile } from 'node:fs/promises';
import { relayError } from '../protocol.js';
import { isUuid, validateMessage } from '../interaction/message.js';
import { requireBinding, validateMember } from '../identity/addressed.js';
import { connectSocket } from '../serve/client.js';

/** @param {string} message */
const usage = (message) => relayError('USAGE', message);

/** @param {string} file @param {NodeJS.ReadableStream} stdin */
async function inputMessage(file, stdin) {
  let text;
  if (file === '-') {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
    text = Buffer.concat(chunks).toString('utf8');
  } else text = await readFile(file, 'utf8');
  let decoded;
  try { decoded = JSON.parse(text); }
  catch { throw relayError('INVALID_MESSAGE', 'message file is not JSON'); }
  return validateMessage(decoded);
}

/**
 * @param {{action:string,args:string[],file?:string,revision?:string,since?:string,socketPath:string,
 *  whoami:()=>Promise<import('../types.js').WhoamiResult>,readAgents:()=>Promise<Record<string,import('../types.js').Agent>|null>,
 *  processOps: Pick<import('../types.js').ProcessOps,'probe'>,write:(value:unknown)=>Promise<void>,stdin:NodeJS.ReadableStream}} options
 */
export async function runAddressed({ action, args, file, revision, since, socketPath, whoami, readAgents, processOps, write, stdin }) {
  const recover = action === 'recover';
  if (recover) {
    action = args[0]; args = args.slice(1);
    if (!['status', 'withdraw', 'take'].includes(action)) throw usage('addressed recover needs status, withdraw or take');
  }
  const messageAction = action === 'submit' || action === 'answer';
  const listing = action === 'list' || action === 'watch';
  const [id] = args;
  if (messageAction ? !file || args.length !== 0 : listing ? args.length !== 0 : args.length !== 1 || !isUuid(id)) {
    throw usage(messageAction ? `addressed ${action} requires --file PATH or -`
      : listing ? `addressed ${action} takes no positional arguments` : `addressed ${action} needs a question UUID`);
  }
  if (since !== undefined && (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since)))) throw usage('--since must be a nonnegative safe integer');
  const message = messageAction ? await inputMessage(/** @type {string} */ (file), stdin) : null;
  const who = await whoami();
  if (who.status === 'unresolved') throw relayError(who.code, who.message);
  /** @type {import('../types.js').AddressedActor} */
  let actor;
  if (recover) {
    if (who.status !== 'outside' || who.nativeSession) throw relayError('NO_SESSION', 'recover must run from a local terminal outside any agent session');
    actor = { kind: 'local-user' };
  } else {
    if (who.status !== 'resolved') throw relayError('NO_SESSION', `addressed ${action} must run inside the addressed agent session`);
    if (who.agent.scope === 'worker') throw relayError('WORKER_SESSION', 'a worker cannot act as its root session');
    actor = validateMember({ agentId: who.agent.id, process: who.agent.process });
  }
  const conn = await connectSocket(socketPath);
  try {
    if (action === 'watch') {
      let lastEmitted = since === undefined ? 0 : Number(since);
      let output = Promise.resolve();
      /** @type {unknown} */
      let outputError;
      const unsubscribe = conn.onPush((event) => {
        if (event.type !== 'agent.entry') return;
        output = output.then(async () => {
          if (outputError) return;
          await write(event);
          if (Number.isSafeInteger(event.entry.seq)) lastEmitted = Math.max(lastEmitted, /** @type {number} */ (event.entry.seq));
        }).catch((error) => { outputError = error; conn.close(); });
      });
      try {
        const ready = await conn.request('agent.watch', { actor, since: lastEmitted });
        if (!ready.ok) throw relayError(ready.error.code, ready.error.message);
        await conn.closed;
        await output;
        if (outputError) throw outputError;
        throw relayError('WATCH_INTERRUPTED', `addressed watch ended after sequence ${lastEmitted}. Resume with --since ${lastEmitted}`);
      } finally { unsubscribe(); }
    }
    /** @type {Record<string,unknown>} */
    let fields = { actor, id };
    if (action === 'submit') {
      if (message?.kind !== 'question' || message.to.kind !== 'agent') throw relayError('INVALID_MESSAGE', 'submit needs an agent-addressed question');
      const rows = await readAgents();
      const row = rows?.[message.to.agentId];
      if (!row?.process) throw relayError('BINDING_UNCONFIRMED', 'recipient has no registered process handle');
      const recipient = validateMember({ agentId: row.id, process: row.process });
      requireBinding(recipient, rows, processOps);
      fields = { actor, recipient, message };
    }
    if (action === 'answer') {
      if (message?.kind !== 'answer') throw relayError('INVALID_MESSAGE', 'answer needs an answer message');
      fields = { actor, message };
    }
    if (action === 'receive') fields.revision = revision ?? null;
    if (action === 'list') fields.since = since === undefined ? undefined : Number(since);
    if (!['submit', 'status', 'withdraw', 'take', 'get', 'receive', 'answer', 'list'].includes(action)) throw usage('unknown addressed operation');
    const { ok, ...response } = await conn.request(/** @type {Exclude<keyof import('../types.js').AddressedResponses,'agent.attempt'|'agent.watch'>} */ (`agent.${action}`), fields);
    if (!ok && 'error' in response) throw relayError(response.error.code, response.error.message);
    await write(response);
  } finally { conn.close(); }
}
