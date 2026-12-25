import { runServe } from '../../src/serve/serve.js';
import { tempState } from './relay-state.js';
// relay serve in this process, on its own temporary state directory (or the one given). `env` adds
// settings, and `io` replaces the file layer. `ready` is what the service reported, and `done` is the
// runServe promise, which rejects when the service fails by itself. stop() and restart() work whether
// the service is running, stopped or failed. A restart keeps the state directory and the settings,
// and gets the real file layer unless its options name another.
export async function startServe(t, { env = {}, io, stateDir } = {}) {
  const abort = new AbortController(), reported = Promise.withResolvers();
  let settled = Promise.resolve();
  const stop = () => { abort.abort(); return settled; };
  t.after(stop); // before tempState registers its removal: after hooks run in order, and the service must go first
  const serveEnv = { ...env, RELAY_STATE_DIR: stateDir ?? (await tempState(t)).stateDir };
  const done = runServe({ env: serveEnv, io, signal: abort.signal, ready: reported.resolve, log: () => {} });
  settled = done.then(() => {}, () => {});
  const ready = await Promise.race([reported.promise,
    done.then(() => { throw new Error('relay serve stopped before it was ready'); })]);
  return { env: serveEnv, ready, done, stop,
    restart: async (options = {}) => { await stop(); return startServe(t, { env: serveEnv, ...options, stateDir: serveEnv.RELAY_STATE_DIR }); } };
}
