// Teardown in reverse order of setup. Node runs t.after hooks in registration order and skips the
// rest once one throws, so removing a directory its owner still writes to can fail and leave the
// owner's sockets and timers holding the test process open.

/** @type {WeakMap<object, {releases: (() => unknown)[], ended: boolean}>} */
const stacks = new WeakMap();

/**
 * Registers release to run when t ends: last registered first, each one even after another throws.
 * Register a release after whatever it frees resources for: a gate after the code that waits on it.
 * @param {{after: (hook: () => Promise<void>) => void, signal?: AbortSignal}} t @param {() => unknown} release
 */
export function cleanup(t, release) {
  let stack = stacks.get(t);
  if (!stack) {
    // Node never runs a hook added to a test that has already timed out.
    const created = { releases: [], ended: Boolean(t.signal?.aborted) };
    stack = created;
    stacks.set(t, created);
    t.after(() => unwind(created));
  }
  stack.releases.push(release);
  // A timed-out test's body keeps running, so what it opens after teardown is released at once.
  if (stack.ended) void unwind(stack);
}

/** @param {{releases: (() => unknown)[], ended: boolean}} stack */
async function unwind(stack) {
  const errors = [];
  while (stack.releases.length) {
    const release = /** @type {() => unknown} */ (stack.releases.pop());
    try { await release(); } catch (error) { errors.push(error); }
  }
  stack.ended = true;
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `${errors.length} cleanups failed`);
}
