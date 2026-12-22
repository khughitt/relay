// @ts-check
// In-process, credential-free Gemini stand-in for the agy live probes. agy's Gemini provider is pointed at it
// with a base URL override, so it serves only `POST /v1beta/models/<model>:streamGenerateContent` as SSE and
// answers 404 to everything else: a probe must notice any other call. Loopback only (127.0.0.1).
//
// "Main" rule: a request is a main request when the model in its route equals the `mainModel` option, and an
// auxiliary request (titles and the like, served by another model) otherwise. Verdicts count main requests only.
//
// Timeline: with a `timeline` path, each served request appends one JSON line `{ source: 'model', n, main, at }`
// on receipt (before the body is read and before any hold), as a single append write. The capture shim appends
// to the same file, so line order is event order. `at` is epoch milliseconds.
import { appendFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const ROUTE = /^\/v1beta\/models\/([^/:?]+):streamGenerateContent$/;
/** Probe markers are tokens of this shape; `markersIn` finds them in what reached the model. */
export const MARKER_PATTERN = /RELAY-PROBE-MARKER-[A-Za-z0-9_-]+/g;

/**
 * @typedef {{ n: number, route: string, model: string, main: boolean, body: any }} GeminiRequest
 * @typedef {{ text: string } | { functionCall: { name: string, args: any } } | { hold: true }} GeminiReply
 */

const chunk = (/** @type {any} */ parts, /** @type {any} */ extra = {}) =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, ...extra }], usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 } })}\n\n`;

/** @param {any} reply @returns {string[]} SSE chunks */
function sseOf(reply) {
  if (typeof reply?.text === 'string') return [chunk([{ text: reply.text }]), chunk([{ text: '' }], { finishReason: 'STOP' })];
  if (typeof reply?.functionCall?.name === 'string') return [chunk([{ functionCall: { name: reply.functionCall.name, args: reply.functionCall.args ?? {} } }], { finishReason: 'STOP' })];
  throw new Error(`script returned an invalid reply: ${JSON.stringify(reply)}`);
}

/**
 * @param {{ dir: string, script: (request: GeminiRequest) => GeminiReply | Promise<GeminiReply>, mainModel: string,
 *   timeline?: string, maxBodyBytes?: number }} options
 * @returns {Promise<{ url: string, stop: () => Promise<void> }>}
 */
export async function startGeminiStub({ dir, script, mainModel, timeline, maxBodyBytes = 16 * 1024 * 1024 }) {
  if (typeof mainModel !== 'string' || mainModel === '') throw new Error('startGeminiStub: mainModel is required');
  if (typeof script !== 'function') throw new Error('startGeminiStub: script must be a function');
  let count = 0;
  /** @type {Error | undefined} */ let failure;
  /** @type {Promise<void> | undefined} */ let closing;
  const server = http.createServer(async (req, res) => {
    const match = ROUTE.exec((req.url ?? '').split('?')[0]);
    if (req.method !== 'POST' || !match) { req.resume(); res.writeHead(404).end('not found'); return; }
    const model = decodeURIComponent(match[1]);
    const main = model === mainModel;
    const n = ++count;
    if (timeline) appendFileSync(timeline, `${JSON.stringify({ source: 'model', n, main, at: Date.now() })}\n`);
    try {
      const chunks = []; let size = 0;
      for await (const piece of req) { size += piece.length; if (size > maxBodyBytes) throw new Error('request body over limit'); chunks.push(piece); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const route = /** @type {string} */ (req.url);
      writeFileSync(join(dir, `model-${n}.json`), JSON.stringify({ route, model, main, body }));
      const reply = await script({ n, route, model, main, body });
      // A hold is never answered: the connection is dropped by stop().
      if (reply && 'hold' in reply && reply.hold === true) return;
      const events = sseOf(reply);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of events) res.write(event);
      res.end();
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end('stub-error');
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const stop = async () => {
    closing ??= new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await closing;
    if (failure) throw new Error(`gemini stub script failed: ${failure.message}`, { cause: failure });
  };
  return { url: `http://127.0.0.1:${port}`, stop };
}

/**
 * The text a request carried to the model: the text parts of `systemInstruction`, then of `contents`, one per line.
 * Tool declarations and function responses are not model-visible prompt text and are left out.
 * @param {any} body @returns {string}
 */
export function requestText(body) {
  return [
    ...(body?.systemInstruction?.parts ?? []),
    ...(body?.contents ?? []).flatMap((/** @type {any} */ content) => content?.parts ?? []),
  ].flatMap((/** @type {any} */ part) => (typeof part?.text === 'string' ? [part.text] : [])).join('\n');
}

/**
 * The markers present in a request body, read from `systemInstruction` and `contents` (text parts only), in order
 * of first appearance and without repeats. `pattern` (global) names what a marker is: probe tokens by default, or a
 * probe's own frame such as the Stop probes' `relay addressed get <ID>` reasons.
 * @param {any} body @param {RegExp} [pattern] @returns {string[]}
 */
export function markersIn(body, pattern = MARKER_PATTERN) {
  if (!pattern.global) throw new Error('markersIn: the pattern must be global');
  return [...new Set(requestText(body).match(pattern) ?? [])];
}
