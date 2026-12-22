// @ts-check
// Resolve the caller once, then keep the same wait identity through socket recovery.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { paths } from '../bus/paths.js';
import { createProcessOps } from '../bus/proc.js';
import { LOCAL_ISSUER, holdText, holdTime } from '../interaction/hold.js';
import { relayError } from '../protocol.js';
import { connectSocket } from '../serve/client.js';
import { servePaths } from '../serve/socket-path.js';
import { resolveActor, readCliJson, unwrapReply } from './session.js';
import { LAUNCH_EXITS, LEAVE_EXITS, enterLaunch, leaveLaunch } from './quiet-host-launch.js';

/** @typedef {import('../types.js').Connection} Connection */
/** @typedef {import('../types.js').QuietWaitReply} WaitReply */
/** @typedef {{actor: import('../types.js').PeerMember, id:string, attachmentId:string,process:import('../types.js').Handle}} Attachment */
const MAX_SLICE_MS = 10 * 60 * 1000;
const CONNECT_MS = 1000;
/** @param {string} socketPath @param {AbortSignal} signal */
const connect = (socketPath, signal) => connectSocket(socketPath, { signal, maxReplyBytes: 1024 * 1024 });
/** @param {string} socketPath @param {Attachment} fields @param {number} sliceMs @param {AbortSignal} cancelled */
export async function waitQuietHost(socketPath, fields, sliceMs, cancelled) {
  const limit = performance.now() + sliceMs;
  let expiresAt = /** @type {number|null} */ (null), outage = false;
  const remaining = () => limit - performance.now();
  const transport = () => ({ id: fields.id, expiresAt, outcome: expiresAt !== null && Date.now() >= expiresAt
    ? 'service unavailable at last known expiry' : 'service unavailable' });
  /** @param {WaitReply} reply */
  const correlated = (reply) => reply.id === fields.id && reply.attachmentId === fields.attachmentId && holdTime(reply.expiresAt);
  /** @param {Connection} conn @param {number} [releasedRevision] */
  const detach = async (conn, releasedRevision) => {
    const timer = AbortSignal.timeout(250);
    await Promise.race([
      conn.request('quiet-host.detach', { ...fields, releasedRevision }).catch(() => {}),
      new Promise((resolve) => timer.addEventListener('abort', resolve, { once: true })),
    ]);
  };
  while (!cancelled.aborted && remaining() > 0) {
    /** @type {Connection|undefined} */
    let conn;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(CONNECT_MS, remaining())));
    try {
      conn = await connect(socketPath, controller.signal);
      const pushed = /** @type {PromiseWithResolvers<WaitReply|'lost'|'time'|'cancel'>} */ (Promise.withResolvers());
      conn.onPush((event) => {
        if (event.type === 'quiet-host.closed' && correlated(event)) pushed.resolve(event);
      });
      const initial = unwrapReply(await conn.request('quiet-host.wait', fields));
      if (!correlated(initial) || !['held', 'released'].includes(initial.outcome)) throw relayError('INVALID_REPLY', 'invalid hold wait attachment');
      clearTimeout(timer);
      expiresAt = initial.expiresAt;
      outage = false;
      if (initial.close && initial.outcome === 'released') {
        await detach(conn, initial.close.revision);
        return { id: initial.id, outcome: 'released', close: initial.close, expiresAt };
      }
      if (initial.outcome !== 'held' || initial.close !== null) throw relayError('INVALID_REPLY', 'quiet-host wait lacks a close');
      const span = Math.max(0, Math.min(remaining(), expiresAt - Date.now()));
      const stop = () => pushed.resolve('cancel');
      const wake = setTimeout(() => pushed.resolve('time'), span);
      cancelled.addEventListener('abort', stop, { once: true });
      if (cancelled.aborted) stop();
      conn.closed.then(() => pushed.resolve('lost'));
      const next = await pushed.promise.finally(() => {
        clearTimeout(wake);
        cancelled.removeEventListener('abort', stop);
      });
      if (typeof next === 'object' && next.close && next.outcome === 'released') {
        await detach(conn, next.close.revision);
        return { id: next.id, outcome: 'released', close: next.close, expiresAt: next.expiresAt };
      }
      if (next === 'cancel' || (next === 'time' && remaining() <= 0)) {
        await detach(conn);
        return { id: fields.id, expiresAt, outcome: next === 'cancel' ? 'cancelled' : 'still held' };
      }
      if (next === 'lost') outage = true;
      // At the last known expiry, reattach once to learn an extension or the saved close.
    } catch (caught) {
      const error = /** @type {import('../types.js').Failure} */ (caught);
      if (error.code !== 'SERVE_UNAVAILABLE' && error.code !== 'INVALID_REPLY') throw caught;
      outage = true;
    } finally {
      clearTimeout(timer);
      conn?.close();
    }
    if (outage && (expiresAt === null || Date.now() >= expiresAt)) return transport();
    if (outage) await delay(Math.max(0, Math.min(150, remaining(), /** @type {number} */ (expiresAt) - Date.now())), undefined, { signal: cancelled }).catch(() => {});
  }
  return cancelled.aborted ? { id: fields.id, expiresAt, outcome: 'cancelled' } : transport();
}

/** @param {string|undefined} value @param {string} flag @param {boolean} [required] */
function millis(value, flag, required = true) {
  if (value === undefined && !required) return undefined;
  const number = Number(value);
  if (value === undefined || !/^\d+$/.test(value) || !holdTime(number)) throw relayError('USAGE', `${flag} needs a nonnegative integer`);
  return number;
}
const verbs = /** @type {const} */ (['open','extend','close','lookup','status','watch','received','check','wait','enter','leave']);
/** @param {string} action @param {string[]} args @param {import('./output.js').Flags} f
 * @param {import('./output.js').CliOutput} output @param {NodeJS.ProcessEnv} env
 * @param {() => Promise<import('../types.js').WhoamiResult>} whoami */
export async function cliQuietHost(action, args, f, { mode, out }, env, whoami) {
  const verb = verbs.find((v) => v === action);
  if (!verb || args.length !== 1) throw relayError('USAGE', 'quiet-host needs one request UUID or lookup identity');
  const id = args[0], socketPath = servePaths(paths(env).stateDir).socketPath;
  /** @param {unknown} value */
  const write = (value) => out(`${JSON.stringify(value, null, mode === 'pretty' && verb !== 'watch' ? 2 : 0)}\n`);
  if (verb === 'lookup') {
    try {
      const conn = await connect(socketPath, AbortSignal.timeout(CONNECT_MS));
      try {
        const reply = unwrapReply(await conn.request('quiet-host.lookup', { agentId: id }));
        if (!Array.isArray(reply.obligations) || !reply.obligations.every((o) => holdText(o.id) && holdTime(o.expiresAt))) {
          throw relayError('INVALID_REPLY', 'lookup lacks valid obligations');
        }
        await write({ state: 'known', obligations: reply.obligations.filter((o) => o.expiresAt > Date.now()) });
      } finally { conn.close(); }
    } catch {
      await write({ state: 'unknown', obligations: [] });
    }
    return 0;
  }
  // Launch admission needs no agent session: a standalone launcher calls it too.
  if (verb === 'leave') {
    const result = await leaveLaunch(socketPath, id);
    await write(result);
    return LEAVE_EXITS[result.state];
  }
  if (verb === 'enter') {
    const pid = f['--pid'], label = f['--label'];
    if (pid === undefined || !/^[1-9]\d*$/.test(pid) || !Number.isSafeInteger(Number(pid))) throw relayError('USAGE', '--pid needs a process ID');
    if (label === undefined) throw relayError('USAGE', 'enter needs --label');
    const waitMs = millis(f['--wait-ms'], '--wait-ms', false) ?? null;
    let launcher = null;
    try { launcher = createProcessOps().handleOf(Number(pid)); } catch { launcher = null; }
    if (!launcher) {
      await write({ state: 'refused', code: 'BINDING_UNCONFIRMED' });
      return LAUNCH_EXITS.refused;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const result = await enterLaunch(socketPath, { id, launcher, label }, waitMs, controller.signal);
      await write(result);
      return LAUNCH_EXITS[result.state];
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  }
  const agent = resolveActor(await whoami(), { allowUser: true, allowWorker: true, command: `quiet-host ${verb}` });
  if (agent && !agent.process) throw relayError('BINDING_UNCONFIRMED', 'quiet-host requires a full session process handle');
  const actor = agent ? { agentId: agent.id, process: /** @type {import('../types.js').Handle} */ (agent.process) } : LOCAL_ISSUER;
  if ((verb === 'open' || verb === 'extend') && agent) throw relayError('FORBIDDEN', 'only the local user may open or extend a hold');
  if (verb === 'wait') {
    if ('kind' in actor) throw relayError('FORBIDDEN', 'wait requires a bound member');
    const processHandle = createProcessOps().handleOf(process.pid);
    if (!processHandle) throw relayError('BINDING_UNCONFIRMED', 'cannot capture the wait process');
    const slice = millis(f['--slice-ms'], '--slice-ms', false) ?? MAX_SLICE_MS;
    if (slice < 1 || slice > MAX_SLICE_MS) throw relayError('USAGE', `--slice-ms must be between 1 and ${MAX_SLICE_MS}`);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const reply = await waitQuietHost(socketPath, { actor, id, process: processHandle, attachmentId: f['--attachment-id'] ?? randomUUID() }, slice, controller.signal);
      await write(reply);
      return reply.outcome.startsWith('service unavailable') ? 1 : 0;
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  }
  // The flags and the exemption file are checked before the service is contacted.
  /** @type {Record<string,unknown>} */
  const fields = { id, actor };
  if (verb === 'open') {
    fields.expiresAt = millis(f['--expires-at'], '--expires-at');
    fields.deadline = millis(f['--deadline'], '--deadline');
    fields.exemption = f['--exemption'] ? await readCliJson(f['--exemption'], '--exemption') : null;
  }
  if (verb === 'extend' || verb === 'close') fields.operationId = f['--operation-id'] ?? randomUUID();
  if (verb === 'extend') {
    fields.revision = millis(f['--revision'], '--revision');
    fields.expiresAt = millis(f['--expires-at'], '--expires-at');
  }
  if (verb === 'status' && f['--verified']) fields.verified = true;
  const conn = await connectSocket(socketPath, { maxReplyBytes: 1024 * 1024 });
  try {
    if (verb === 'watch') {
      let writing = Promise.resolve();
      conn.onPush((event) => {
        if (event.type === 'quiet-host.status') writing = writing.then(() => write(event.status));
      });
      unwrapReply(await conn.request('quiet-host.watch', { id, actor }));
      await conn.closed;
      await writing;
      return 0;
    }
    const { ok, reqId, ...response } = /** @type {Record<string,unknown>} */ (unwrapReply(await conn.request(`quiet-host.${verb}`, fields)));
    await write(response);
    return 0;
  } finally { conn.close(); }
}
