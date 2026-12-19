// @ts-check
// CLI views of the registry and caller identity.
import { printable } from '../identity/whoami.js';
import { relayError } from '../protocol.js';
import { presentRows } from './pretty.js';

/** @param {string} message */
const usage = (message) => relayError('USAGE', message);

/** @param {string[]} rest @param {import("./output.js").CliOutput} output
 * @param {() => Promise<import('../types.js').WhoamiResult>} whoami */
export async function showIdentity(rest, {mode, out}, whoami) {
  if (rest.length !== 0) throw usage('whoami takes no arguments');
  const result = await whoami();
  if (mode === 'json') await out(`${JSON.stringify(result)}\n`);
  else {
    const line = result.status === 'resolved'
      ? `resolved ${printable(result.agent.id)} (${printable(result.harness)}, ${printable(result.agent.project)})`
      : result.status === 'outside' ? 'outside'
        : `unresolved ${printable(result.harness)} ${printable(result.code)}: ${printable(result.message)}`;
    await out(`${line}\n`);
  }
  return 0;
}

/** @param {string[]} rest @param {import("./output.js").CliOutput} output
 * @param {() => ReturnType<typeof import('../bus/transaction.js').listAgents>} readList */
export async function list(rest, {mode, silent, out, width, color}, readList) {
  if (rest.length !== 0) throw usage('list takes no arguments');
  const r = await readList();
  if (silent) return 0;
  if (mode === 'json') await out(`${JSON.stringify(r)}\n`);
  else {
    const agents = Object.values(r.snapshot?.agents ?? {});
    await out(presentRows(agents.map(a => [
      { label: 'session', text: a.id },
      { label: 'harness', text: a.harness, harness: a.harness },
      { label: 'state', text: a.state },
      { label: 'scope', text: a.scope },
      { label: 'root session', text: a.root ? `root=${a.root}` : '' },
    ]), { width, color }));
  }
  return 0;
}

/** @param {{outerMs?: number, subscribersPath: string}} request @param {import("./output.js").CliOutput} output
 * @param {typeof import('../dispatch.js').reconcile} reconcile */
export async function reap(request, {mode, silent, out, err}, reconcile) {
  let reaped;
  try { reaped = await reconcile(request); }
  catch (error) { await err((/** @type {any} */ (error)?.recovery ?? []).map((/** @type {string} */ l) => `${l}\n`).join('')); throw error; }
  const { result, diagnostics } = reaped;
  if (!silent) {
    if (mode === 'json') await out(`${JSON.stringify({ reaped: result.reaped.length })}\n`);
    else await out(`Reaped ${result.reaped.length} agent(s).\n`);
  }
  await err([...result.diagnostics.map((d) => `${d.code}: ${d.message}`), ...diagnostics].map((l) => `${l}\n`).join(''));
  return result.diagnostics.some((d) => ['LOCK_CLEANUP_FAILED', 'LOCK_OWNERSHIP_LOST'].includes(d.code)) ? 1 : 0;
}

/** @param {import('../types.js').Failure} error */
export function identityFailure(error) {
  const failure = /** @type {Error & import('../types.js').NativeEvidence & {code: string}} */ (error);
  return { schema: 1, status: 'failed', code: failure.code, message: printable(failure.message),
    native: failure.native, nativeSource: failure.nativeSource, nativeSession: failure.nativeSession };
}

export { printable };
