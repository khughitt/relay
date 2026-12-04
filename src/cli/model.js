// @ts-check
// Render the calling harness's active model.
import { relayError } from '../protocol.js';
import { renderAnswer } from '../model-identity.js';


/** @param {import('./output.js').Flags} f @param {import("./output.js").CliOutput} output @param {NodeJS.ProcessEnv} env */
export async function model(f, {mode, out, err}, env) {
  if (!['codex', 'agy'].includes(f['--harness']) || Object.keys(f).length !== 1) throw relayError('USAGE', 'model requires --harness codex or agy');
  const result = f['--harness'] === 'codex'
    ? (await import('../adapters/codex-model.js')).resolveCodexModel({ env })
    : await (await import('../adapters/agy-model.js')).resolveAgyModel({ env });
  const rendered = renderAnswer(result, mode);
  await out(rendered.stdout);
  await err(rendered.stderr);
  return 0;
}
