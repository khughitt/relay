// @ts-check
// A real notice service in one relay state directory, for timing a mid-turn presentation from end to end: the given
// relay checkout's own inbox and socket server, run in this process, with one sender and one recipient session. The
// recipient is the calling process, which the timed hooks must resolve as their session (run.mjs, becomeHarness).
// Everything it serves is synthetic, and it writes only inside the state directory.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Opens the service. `submit` puts one fresh notice for the recipient session in the inbox and returns its id, which
 * the hook's reply carries when it presents the notice; `attempts` counts the mid-turn reservations received so far.
 * @param {{relay: string, stateDir: string, harness: string, sessionId: string}} options relay is the checkout whose service runs
 * @returns {Promise<{submit: () => Promise<string>, attempts: () => number, close: () => Promise<void>}>}
 */
export async function openNoticeService({ relay, stateDir, harness, sessionId }) {
  const load = (/** @type {string} */ file) => import(pathToFileURL(join(relay, 'src', file)).href);
  const [{ createProcessOps, paths, readSnapshot }, { openInbox }, { serveSocket }, { servePaths }, { expectAnswers }] = await Promise.all(
    ['index.js', 'serve/inbox.js', 'serve/socket.js', 'serve/socket-path.js', 'routes/index.js'].map(load));
  const ops = createProcessOps(), relayPaths = paths({ RELAY_STATE_DIR: stateDir });
  const handle = (/** @type {number|undefined} */ pid) => (pid === undefined ? null : ops.handleOf(pid)) ?? (() => { throw new Error(`no process handle for ${pid}`); })();
  const sleeper = spawn('/bin/sleep', ['3600000'], { stdio: 'ignore' });
  const exited = new Promise((done) => { sleeper.once('exit', done); sleeper.once('error', done); });
  /** @type {{close: () => Promise<void>}|null} */
  let server = null;
  const close = async () => {
    await server?.close(); server = null;
    if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill();
    await exited;
  };
  try {
    const recipient = { agentId: `${harness}:${sessionId}`, process: handle(process.pid) };
    const sender = { agentId: `codex:notice-sender-${randomUUID()}`, process: handle(sleeper.pid) };
    // The service reads only a row's identity and process. The recipient's published row wins once a hook has
    // written one; a first call in a fresh state directory presents before it publishes.
    const row = ({ agentId, process }) => ({ id: agentId, harness: agentId.split(':', 1)[0], sessionId: agentId.slice(agentId.indexOf(':') + 1), scope: 'session', process });
    const { inbox } = await openInbox({ stateDir: relayPaths.stateDir, expectAnswers, processOps: ops, addressedAdmission: true, noticeAdmission: true,
      readAgents: async (/** @type {any} */ timing) => ({ [recipient.agentId]: row(recipient), ...((await readSnapshot({ paths: relayPaths, ...timing }))?.agents ?? {}), [sender.agentId]: row(sender) }) });
    let attempts = 0;
    const attemptNotices = inbox.addressed.attemptNotices;
    inbox.addressed.attemptNotices = (/** @type {any} */ actor, /** @type {string} */ boundary, /** @type {any[]} */ ...rest) => {
      if (boundary === 'mid-turn') attempts++;
      return attemptNotices(actor, boundary, ...rest);
    };
    server = await serveSocket({ inbox, socketPath: servePaths(relayPaths.stateDir).socketPath, processOps: ops, log: () => {} });
    return {
      submit: async () => {
        const now = Date.now(), id = randomUUID();
        const submitted = await inbox.addressed.submit(sender, recipient, { schema: 1, id, kind: 'notice', correlationId: id,
          from: { kind: 'agent', agentId: sender.agentId }, to: { kind: 'agent', agentId: recipient.agentId }, createdAt: now,
          context: { project: null, taskId: null, cwd: '/' }, body: { expiresAt: now + 600_000, title: 'timed notice', text: 'timed notice', level: 'info' } });
        if (submitted.error) throw new Error(`notice submit refused: ${submitted.error.code}`);
        return id;
      },
      attempts: () => attempts,
      close,
    };
  } catch (error) { await close(); throw error; }
}
