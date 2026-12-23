// @ts-check
// Start the foreground service or send it a native ask hook request.
import { relayError } from '../protocol.js';
import { INSTALL_HARNESSES } from '../commands.js';
import { paths } from '../bus/paths.js';
import { servePaths } from '../serve/socket-path.js';

/** @param {string} message */
const usage = (message) => relayError('USAGE', message);

/** @param {string[]} rest @param {NodeJS.ProcessEnv} env */
export async function serve(rest, env) {
  if (rest.length) throw usage('serve takes no arguments');
  const controller = new AbortController(), stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try { await (await import('../serve/serve.js')).runServe({ env, signal: controller.signal }); }
  finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
  return 0;
}

/** @param {string[]} rest @param {import("./output.js").CliOutput} output @param {NodeJS.ProcessEnv} env @param {import('node:stream').Readable} stdin */
export async function ask(rest, {out, err}, env, stdin) {
  const [flag, harness, ...tail] = rest;
  if (flag !== '--harness' || !harness || harness.startsWith('-')) throw usage('ask requires --harness NAME first');
  if (!INSTALL_HARNESSES.includes(harness)) throw usage(`--harness must be one of ${INSTALL_HARNESSES.join(', ')}, got ${JSON.stringify(harness)}`);
  if (harness !== 'claude-code') throw usage('the ask route exists only for claude-code');
  const handback = tail[0] === '--handback';
  if (handback) tail.shift();
  if (tail.length !== 1 || !['PreToolUse', 'PostToolUse'].includes(tail[0])) throw usage('ask requires [--handback] then exactly one EVENT: PreToolUse or PostToolUse');
  try {
    const [{ runAsk }, { connectSocket }] = await Promise.all([import('../routes/ask.js'), import('../serve/client.js')]);
    const r = await runAsk({ nativeEvent: tail[0], handback, stdin, env, connect: connectSocket, socketPath: servePaths(paths(env).stateDir).socketPath });
    await out(r.stdout); await err(r.stderr);
    return r.exitCode;
  } catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught);
    await err(`relay ask: ${error?.code ?? 'ERROR'}: ${error?.message ?? String(error)}\n`);
    return 0;
  }
}
