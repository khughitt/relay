// @ts-check
import { Worker } from 'node:worker_threads';

// A single worker keeps synchronous procfs and ps reads off the socket loop.
// Registry reads may overlap, so correlate replies even if they finish out of order.
/** @param {import('../types.js').Paths} paths */
export function bindingProbes(paths) {
  /** @typedef {Awaited<ReturnType<import('./binding-check.js').ProbeBindings>>} States */
  /** @type {Map<number,PromiseWithResolvers<States>>} */
  const pending = new Map();
  /** @type {Worker|undefined} */
  let worker;
  let closed = false, next = 0;
  function start() {
    const active = new Worker(new URL('./binding-worker.js', import.meta.url), { workerData: paths, env: {} });
    active.on('message', ({ id, states }) => {
      pending.get(id)?.resolve(states);
      pending.delete(id);
    });
    /** @param {Error} error */
    const failed = error => {
      if (worker !== active) return;
      worker = undefined;
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    };
    active.once('error', failed);
    active.once('exit', code => failed(new Error(`binding worker exited (${code})`)));
    return active;
  }
  /** @type {import('./binding-check.js').ProbeBindings} */
  const probe = async (members, deadline) => {
    if (closed) throw new Error('binding probes closed');
    worker ??= start();
    const id = ++next;
    const request = Promise.withResolvers();
    worker.postMessage({ id, members, deadline });
    pending.set(id, request);
    return request.promise;
  };
  return { probe, close: async () => { closed = true; await worker?.terminate(); } };
}
