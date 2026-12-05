// @ts-check
// Local CLI for the identity-bound broadcast operations.
import { randomUUID } from 'node:crypto';
import { paths } from '../bus/paths.js';
import { holdTime, LOCAL_ISSUER } from '../interaction/hold.js';
import { relayError } from '../protocol.js';
import { servePaths } from '../serve/socket-path.js';
import { readCliInput, resolveActor, unwrapReply, withSocket } from './session.js';

/** @param {string|undefined} value */
function revisionOf(value) {
  const revision = Number(value);
  if (!value || !/^\d+$/.test(value) || !holdTime(revision) || revision < 1) {
    throw relayError('USAGE', '--revision needs a positive integer');
  }
  return revision;
}

/** @param {string} file @param {NodeJS.ReadableStream} stdin */
async function readJson(file, stdin) {
  const content = await readCliInput(file, 'message', stdin);
  try { return JSON.parse(content); }
  catch { throw relayError('USAGE', 'broadcast input must be valid JSON'); }
}

/** @param {string} action @param {string[]} args @param {import('./output.js').Flags} f
 * @param {import('./output.js').CliOutput} output @param {NodeJS.ProcessEnv} env
 * @param {() => Promise<import('../types.js').WhoamiResult>} whoami @param {NodeJS.ReadableStream} stdin */
export async function cliBroadcast(action, args, f, { mode, out }, env, whoami, stdin) {
  if (args.length !== (action === 'lookup' ? 0 : 1)) {
    throw relayError('USAGE', action === 'lookup' ? 'broadcast lookup takes no arguments' : 'broadcast needs one request UUID');
  }
  const allowUser = ['open','close','status','check'].includes(action);
  const agent = resolveActor(await whoami(), { allowUser, allowWorker: true, command: `broadcast ${action}` });
  if (agent && !agent.process) throw relayError('BINDING_UNCONFIRMED', 'broadcast requires a full session process handle');
  const actor = agent ? { agentId:agent.id, process:agent.process } : LOCAL_ISSUER;
  /** @type {Record<string,unknown>} */
  const fields = action === 'lookup' ? {actor} : {actor,id:args[0]};
  let verb = action;
  if (action === 'open') {
    if (!f['--file']) throw relayError('USAGE', 'broadcast open needs --file');
    fields.proposal = await readJson(f['--file'], stdin);
  }
  if (['received','accept','decline','close','check'].includes(action)) {
    fields.revision = revisionOf(f['--revision']);
    fields.operationId = f['--operation-id'] ?? randomUUID();
  }
  if (action === 'accept' || action === 'decline') {
    if (!f['--receipt-id'] || action === 'decline' && !f['--reason']) throw relayError('USAGE', 'a decision needs --receipt-id and a decline needs --reason');
    verb = 'decide';
    fields.receiptId = f['--receipt-id'];
    fields.reason = action === 'decline' ? f['--reason'] : null;
    fields.decision = action;
  }
  if (action === 'check') fields.recipient = f['--recipient'] ? await readJson(f['--recipient'], stdin) : null;
  const op = /** @type {keyof import('../types.js').BroadcastResponses} */ (`broadcast.${verb}`);
  return withSocket(servePaths(paths(env).stateDir).socketPath, async conn => {
    const {ok,reqId,...result} = unwrapReply(await conn.request(op,fields));
    const response = action === 'received' ? { ...result, operationId:fields.operationId } : result;
    await out(`${JSON.stringify(response,null,mode === 'pretty' ? 2 : 0)}\n`);
    return 0;
  });
}
