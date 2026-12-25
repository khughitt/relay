// @ts-check
import { paths } from '../bus/paths.js';
import { withLock } from '../bus/lock.js';
import { createProcessOps } from '../bus/proc.js';
import { readSnapshot } from '../bus/transaction.js';
import { ensurePrivateDir } from '../bus/store.js';
import { relayError } from '../protocol.js';
import { hostname } from 'node:os';
import { holdVerifier } from './hold-verifier.js';
import * as fs from 'node:fs/promises';
import { expectAnswers } from '../routes/index.js';
import { bindingProbes } from './binding/index.js';
import { openInbox } from './inbox.js';
import { serveSocket } from './socket.js';
import { checkSocketPath, servePaths } from './socket-path.js';
import { serveConfig } from './config.js';
import { serveHttp } from './http.js';
import {validateEvidence} from './codex/evidence.js';
import {openCodexConnector} from './codex/connector.js';
const DAY_MS = 24 * 3600 * 1000;
/** @param {{env?: NodeJS.ProcessEnv, signal?: AbortSignal, io?: typeof fs, clock?: () => number, processOps?: import("../types.js").ProcessOps, log?: (line: string) => void, onCommit?: (entry: import("../types.js").Entry) => void, reattachMs?: number, ready?: (info: {socketPath: string, httpPort: number|null}) => void}} [options] */
export async function runServe({ env = process.env, signal, io = fs, clock = Date.now, processOps: injectedOps,
  log = (line) => process.stderr.write(`relay serve: ${line}\n`), onCommit = () => {}, reattachMs = 10000, ready = () => {} } = {}) {
  const processOps = injectedOps ?? createProcessOps();
  const config = serveConfig(env);
  if (config.holdVerifier) {
    try {
      if (!(await io.stat(config.holdVerifier)).isFile()) throw new Error('not a regular file');
      await io.access(config.holdVerifier, fs.constants.X_OK);
    } catch (cause) { throw relayError('INVALID_CONFIG', 'RELAY_HOLD_VERIFIER is not an executable file', cause); }
  }
  const registryPaths = paths(env), { stateDir } = registryPaths, sp = servePaths(stateDir);
  checkSocketPath(sp.socketPath); // before the lock, the inbox, or a Codex connection
  await ensurePrivateDir(stateDir, { io });
  /** @param {import("../types.js").Failure} error */
  const report = (error) => log(`${error.code ?? 'ERROR'}: ${error.message}`);
  async function serveUntilAborted() {
    /** @type {import("../types.js").Inbox|null} */
    let inbox = null;
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    let socket = null, web = null, daily = /** @type {NodeJS.Timeout|undefined} */ (undefined), stopping = false;
    /** @type {Awaited<ReturnType<typeof openCodexConnector>>|null} */ let codex = null;
    const arm = () => {
      if (!inbox || stopping) return;
      clearTimeout(timer);
      const at = inbox.nextDeadline();
      if (at !== null) timer = setTimeout(() => (/** @type {import("../types.js").Inbox} */ (inbox)).sweep().then(arm, report), Math.min(Math.max(0, at - clock()), 2 ** 31 - 1));
    };
    const bindings = bindingProbes(registryPaths);
    const verifierLifetime = new AbortController();
    const opened = await openInbox({ stateDir, io, clock, expectAnswers, processOps, probeBindings: injectedOps ? undefined : bindings.probe, addressedAdmission: config.addressedAdmission,
      noticeAdmission: config.noticeAdmission, broadcastAdmission: config.broadcastAdmission,
      quietHost: { host: hostname(), readRegistry: (timing) => readSnapshot({ paths: registryPaths, ...timing }),
        verify: holdVerifier(config.holdVerifier, env, verifierLifetime.signal) },
      readAgents: async (timing) => (await readSnapshot({ paths: registryPaths, ...timing }))?.agents ?? null,
      onCommit: (entry) => { onCommit(entry); queueMicrotask(arm); } });
    inbox = opened.inbox;
    for (const r of opened.rejected) log(`INVALID_ENTRY: quarantined ${r.name}: ${r.reason}`);
    /** @type {(() => void)|undefined} */
    let onAbort;
    try {
      if(config.codex) {
        try { await validateEvidence(config.codex); codex = await openCodexConnector({config:config.codex,inbox,readSnapshot:()=>readSnapshot({paths:registryPaths}),processOps,signal,log}); }
        catch(caught) { log(`CODEX_DISABLED: ${caught instanceof Error?caught.message:'CODEX_EVIDENCE_OR_BINARY'}`); }
      }
      await inbox.prune(); arm();
      daily = setInterval(() => inbox.prune().catch(report), DAY_MS);
      socket = await serveSocket({ inbox, socketPath: sp.socketPath, processOps, reattachMs, log });
      if (config.http) web = await serveHttp({ inbox, http: config.http, readSnapshot: () => readSnapshot({ paths: registryPaths }), clock, log });
      ready({ socketPath: sp.socketPath, httpPort: web?.port ?? null });
      const stopped = new Promise((resolve) => {
        onAbort = () => resolve(null);
        if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      });
      const failure = await Promise.race([stopped, inbox.halted]);
      if (failure) throw failure; // the unit restarts us and startup reconciles
    } finally {
      stopping = true; verifierLifetime.abort(); clearTimeout(timer); clearInterval(daily);
      signal?.removeEventListener('abort', /** @type {() => void} */ (onAbort));
      const cleaned=await Promise.allSettled([codex?.close(),web?.close(),socket?.close()]);
      await bindings.close();
      await inbox.idle();
      if(cleaned.some(result=>result.status==='rejected'))throw relayError('CLEANUP_FAILED','service cleanup failed');
    }
  }
  let held;
  try { held = await withLock(sp.lockPath, serveUntilAborted, { deadline: performance.now() + 2000, processOps }); }
  catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught); if (error.code === 'LOCK_TIMEOUT') throw relayError('SERVE_RUNNING', 'relay serve is already running'); throw error; }
  if (held.cleanupError) report(held.cleanupError);
}
