// @ts-check
import { adapter as claudeCode } from './claude-code.js';
import { adapter as agy } from './agy.js';
import { adapter as codex } from './codex.js';
import { adapter as opencode } from './opencode.js';
import { adapter as pi } from './pi.js';
import { parsePayload } from './payload.js';
import { HARNESSES, isHarnessName } from '../harnesses.js';
import { relayError, validateEvent } from '../protocol.js';
/** @type {Record<import("../types.js").Harness, ReturnType<typeof import("./create-adapter.js").createAdapter>>} */
const adapters = {
  [claudeCode.harness]: claudeCode,
  [codex.harness]: codex,
  [opencode.harness]: opencode,
  [agy.harness]: agy,
  [pi.harness]: pi,
};
/** @param {string} harness */
export function adapterFor(harness) {
  if (!isHarnessName(harness)) throw relayError('UNSUPPORTED_HARNESS', 'unsupported harness');
  return adapters[harness];
}
// The subscriber-facing hook mapping for one native event; UNSUPPORTED_EVENT when the adapter has no decoder for it.
/** @param {import("../types.js").Adapter} adapter @param {string} nativeEvent */
export function hookEventOf(adapter, nativeEvent) {
  if (!Object.hasOwn(adapter.hookEvents, nativeEvent)) throw relayError('UNSUPPORTED_EVENT', 'unsupported harness event');
  return adapter.hookEvents[nativeEvent];
}
// Process boundaries include historical harnesses with no event adapter.
/** @param {import('../types.js').ProcessRow} row @param {{executableOf: (pid: number) => string}} ops */
export function processHarness(row, ops) {
  return HARNESSES.find(name => name === 'opencode' ? row.comm === 'opencode' : adapters[name].isHarness(row, ops));
}
// The nearest harness process, skipping index zero (the caller itself).
// See docs/adapters.md ("Model resolution", "Codex", `source.nearest`).
/** @param {import("../types.js").ProcessRow[]} chain @param {{executableOf: (pid: number) => string}} ops @returns {{harness: string, index: number}|null} */
export function nearestHarness(chain, ops) {
  for (let index = 1; index < chain.length; index++) {
    const harness = processHarness(chain[index], ops);
    if (harness) return { harness, index };
  }
  return null;
}
/** @param {string} harness @param {string} nativeEvent @param {unknown} raw */
export function normalizeEvent(harness, nativeEvent, raw) {
  const adapter = adapterFor(harness);
  adapter.stateForEvent(nativeEvent);
  const kind = adapter.events[nativeEvent].kind;
  const data = parsePayload(raw, nativeEvent, adapter.nativeFields);
  const worker = adapter.workerIdOf?.(data, nativeEvent) ?? null, sessionId = worker ?? data.session_id;
  const background = adapter.backgroundOf?.(data, nativeEvent);
  return validateEvent({ schema: 1, kind, harness, nativeEvent, agentId: `${harness}:${sessionId}`, sessionId,
    ...(worker === null ? {} : { root: `${harness}:${data.session_id}` }), cwd: data.cwd,
    ...(Object.hasOwn(data, 'stop_hook_active') ? { stopHookActive: data.stop_hook_active } : {}),
    ...(background === undefined ? {} : { background }),
    tool: kind === 'before-tool' ? { name: data.tool_name, input: data.tool_input,
      command: data.tool_name === 'Bash' && typeof data.tool_input.command === 'string' ? data.tool_input.command : null } : null });
}
