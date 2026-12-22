// @ts-check
// The addressed question and notice CLI binds each operation to its invoking session.
import { relayError } from '../../protocol.js';
import { validateMessage } from '../../interaction/message.js';
import { isUuid } from '../../interaction/shape.js';
import { requireBinding, validateMember } from '../../identity/addressed.js';
import { readCliInput, resolveActor, unwrapReply, withSocket } from '../session.js';
import { createProcessOps } from '../../bus/proc.js';
import { readSnapshot } from '../../bus/transaction.js';
import { paths } from '../../bus/paths.js';
import { servePaths } from '../../serve/socket-path.js';

/** @param {string} message */
const usage = (message) => relayError('USAGE', message);

/** Recipient listings opt into both addressed entry kinds. */
const ADDRESSED_KINDS = ['question', 'notice'];

/** @param {string} file @param {NodeJS.ReadableStream} stdin */
async function inputMessage(file, stdin) {
  const text = await readCliInput(file, 'message', stdin);
  let decoded;
  try { decoded = JSON.parse(text); }
  catch { throw relayError('INVALID_MESSAGE', 'message file is not JSON'); }
  return validateMessage(decoded);
}

/**
 * @param {{action:string,args:string[],file?:string,revision?:string,since?:string,socketPath:string,
 *  whoami:()=>Promise<import('../../types.js').WhoamiResult>,readAgents:()=>Promise<Record<string,import('../../types.js').Agent>|null>,
 *  processOps: Pick<import('../../types.js').ProcessOps,'probe'>,write:(value:unknown)=>Promise<void>,stdin:NodeJS.ReadableStream}} options
 */
export async function runAddressed({ action, args, file, revision, since, socketPath, whoami, readAgents, processOps, write, stdin }) {
  const recover = action === 'recover';
  if (recover) {
    action = args[0]; args = args.slice(1);
    if (!['status', 'withdraw', 'take'].includes(action)) throw usage('addressed recover needs status, withdraw or take');
  }
  const actions = /** @type {const} */ (['submit', 'status', 'withdraw', 'take', 'get', 'receive', 'answer', 'list', 'watch']);
  const operation = actions.find((candidate) => candidate === action);
  if (operation === undefined) throw usage('unknown addressed operation');
  const messageAction = action === 'submit' || action === 'answer';
  const listing = action === 'list' || action === 'watch';
  const [id] = args;
  if (messageAction ? !file || args.length !== 0 : listing ? args.length !== 0 : args.length !== 1 || !isUuid(id)) {
    throw usage(messageAction ? `addressed ${action} requires --file PATH or -`
      : listing ? `addressed ${action} takes no positional arguments` : `addressed ${action} needs a question or notice UUID`);
  }
  if (since !== undefined && (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since)))) throw usage('--since must be a nonnegative safe integer');
  const message = messageAction ? await inputMessage(/** @type {string} */ (file), stdin) : null;
  if (action === 'submit' && (!(message?.kind === 'question' || message?.kind === 'notice') || message.to.kind !== 'agent')) {
    throw relayError('INVALID_MESSAGE', 'submit needs an agent-addressed question or notice');
  }
  if (action === 'answer' && message?.kind !== 'answer') throw relayError('INVALID_MESSAGE', 'answer needs an answer message');

  const who = await whoami();
  if (recover && who.status !== 'unresolved' && (who.status !== 'outside' || who.nativeSession)) {
    throw relayError('NO_SESSION', 'recover must run from a local terminal outside any agent session');
  }
  const agent = resolveActor(who, { allowUser: recover, allowWorker: false, command: `addressed ${action}` });
  const actor = agent === null ? { kind: /** @type {const} */ ('local-user') }
    : validateMember({ agentId: agent.id, process: agent.process });
  return withSocket(socketPath, async (conn) => {
    if (operation === 'watch') {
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
        unwrapReply(await conn.request('agent.watch', { actor, since: lastEmitted, kinds: ADDRESSED_KINDS }));
        await conn.closed;
        await output;
        if (outputError) throw outputError;
        throw relayError('WATCH_INTERRUPTED', `addressed watch ended after sequence ${lastEmitted}. Resume with --since ${lastEmitted}`);
      } finally { unsubscribe(); }
    }
    /** @type {Record<string,unknown>} */
    let fields = { actor, id };
    if (message?.kind === 'question' && message.to.kind === 'agent') {
      const rows = await readAgents();
      const row = rows?.[message.to.agentId];
      if (!row?.process) throw relayError('BINDING_UNCONFIRMED', 'recipient has no registered process handle');
      const recipient = validateMember({ agentId: row.id, process: row.process });
      requireBinding(recipient, rows, processOps);
      fields = { actor, recipient, message };
    }
    if (message?.kind === 'notice' && message.to.kind === 'agent') {
      // A notice sends whatever recipient the registry still names, or none: the service decides
      // a retry from the stored sender and content, so an exited or replaced recipient never refuses here.
      const row = (await readAgents())?.[message.to.agentId];
      fields = { actor, message, ...(row?.process ? { recipient: validateMember({ agentId: row.id, process: row.process }) } : {}) };
    }
    if (message?.kind === 'answer') fields = { actor, message };
    if (action === 'receive') fields.revision = revision ?? null;
    if (action === 'list') Object.assign(fields, { since: since === undefined ? undefined : Number(since), kinds: ADDRESSED_KINDS });
    const { ok, ...response } = unwrapReply(await conn.request(`agent.${operation}`, fields));
    await write(response);
  });
}

/** @param {string} action @param {string[]} args @param {import('../output.js').Flags} f
 * @param {import("../output.js").CliOutput} output @param {NodeJS.ProcessEnv} env
 * @param {() => Promise<import('../../types.js').WhoamiResult>} whoami @param {NodeJS.ReadableStream} stdin */
export async function cliAddressed(action, args, f, { mode, out }, env, whoami, stdin) {
  const registry = paths(env);
  await runAddressed({ action: action, args, file: f['--file'], revision: f['--revision'], since: f['--since'],
    socketPath: servePaths(registry.stateDir).socketPath, whoami, processOps: createProcessOps(), stdin,
    readAgents: async () => (await readSnapshot({ paths: registry }))?.agents ?? null,
    write: (value) => out(`${JSON.stringify(value, null, mode === 'pretty' && action !== 'watch' ? 2 : 0)}\n`) });
  return 0;
}
