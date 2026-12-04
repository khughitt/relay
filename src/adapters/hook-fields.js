// @ts-check
// Native hook field readers and the common hook payload shape.
import { isAbsolute } from 'node:path';
import { relayError } from '../protocol.js';

const KiB = 1024, MiB = 1024 * KiB;
export const LIMITS = Object.freeze({ small: 4096, id: 1024, path: 8192, name: 256, command: 256 * KiB, prompt: MiB, error: 16 * KiB,
  toolInputBytes: MiB, toolInputDepth: 64, toolInputNodes: 65536, toolResultText: MiB });

/** @template T @param {T} value @returns {import("../types.js").Fact<T>} */
export const valid = (value) => ({ status: 'valid', value });
/** @returns {{status: 'missing'}} */
export const missing = () => ({ status: 'missing' });
/** @returns {{status: 'invalid'}} */
export const invalid = () => ({ status: 'invalid' });
/** @param {unknown} v @returns {v is Record<string, any>} */
export const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {string} s */
export const bytes = (s) => Buffer.byteLength(s, 'utf8');
/** @param {number} limit @param {{nonempty?: boolean}} [options] @returns {(v: unknown) => v is string} */
export const textOf = (limit, { nonempty = false } = {}) => /** @type {(v: unknown) => v is string} */ ((v) => typeof v === 'string' && bytes(v) <= limit && (!nonempty || v.trim().length > 0));
export const smallText = textOf(LIMITS.small), idText = textOf(LIMITS.id, { nonempty: true }), nameText = textOf(LIMITS.name, { nonempty: true });
/** @param {unknown} v @returns {v is string} */
export const absolutePath = (v) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) && bytes(v) <= LIMITS.path;
/** @param {unknown} v @returns {v is boolean} */
export const boolean = (v) => typeof v === 'boolean';
/** @param {unknown} v @returns {v is number} */
export const count = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** @param {unknown} v @returns {v is number} */
export const nonnegative = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;

/**
 * A Fact for one own property: missing when absent, invalid when check rejects it.
 * @template T @param {Record<string, any>} data @param {string} key @param {(v: unknown) => boolean} check @param {(v: any) => T} [project]
 * @returns {import("../types.js").Fact<T>}
 */
export function fact(data, key, check, project = (v) => v) {
  if (!Object.hasOwn(data, key)) return missing();
  return check(data[key]) ? valid(project(data[key])) : invalid();
}

// Structural bounds measured on the native value before any projection: nesting depth, total
// JSON values and serialized size. Returns false as soon as a bound is crossed.
/** @param {unknown} root */
export function withinToolInputBounds(root) {
  let nodes = 0;
  /** @param {unknown} v @param {number} depth @returns {boolean} */
  const walk = (v, depth) => {
    if (++nodes > LIMITS.toolInputNodes) return false;
    if (v === null || typeof v !== 'object') return true;
    if (depth > LIMITS.toolInputDepth) return false;
    for (const child of Array.isArray(v) ? v : Object.values(v)) if (!walk(child, depth + 1)) return false;
    return true;
  };
  return walk(root, 1) && bytes(JSON.stringify(root)) <= LIMITS.toolInputBytes;
}
/** @param {unknown} v */
const toolInputObject = (v) => object(v) && withinToolInputBounds(v);

/** @param {unknown} v @returns {Record<string, any>|null} The decoded tool response object, or null when it is not one. */
function toolResponseObject(v) {
  if (object(v)) return v;
  if (typeof v !== 'string' || bytes(v) > LIMITS.toolResultText) return null;
  try { const decoded = JSON.parse(v); return object(decoded) ? decoded : null; } catch { return null; }
}
/** @param {Record<string, any>} data */
function toolResultFact(data) {
  if (!Object.hasOwn(data, 'tool_response')) return missing();
  const response = toolResponseObject(data.tool_response);
  if (response === null) return invalid();
  return valid({ taskName: fact(response, 'task_name', idText), scheduledForMs: fact(response, 'scheduledFor', nonnegative), id: fact(response, 'id', idText) });
}
/** @type {(message: string) => never} */
export const reject = (message) => { throw relayError('INVALID_INPUT', message); };

/** @param {string} harness @param {import("../types.js").Adapter["workerIdOf"]} workerIdOf @param {string} nativeEvent @param {Record<string, any>} data */
function standardIdentity(harness, workerIdOf, nativeEvent, data) {
  if (!idText(data.session_id)) reject('native input requires a session id');
  const worker = workerIdOf?.(data, nativeEvent) ?? null;
  if (worker !== null && !idText(worker)) reject('invalid worker agent_id');
  const sessionId = worker ?? data.session_id;
  return valid({ agentId: `${harness}:${sessionId}`, sessionId, ...(worker === null ? {} : { root: `${harness}:${data.session_id}` }) });
}

/** @typedef {Record<string, (data: Record<string, any>) => import("../types.js").Fact<any>>} FieldReaders */
/** @typedef {{facts?: FieldReaders, private?: FieldReaders, tool?: true}} HookFields */
/** @typedef {{identity: import("../types.js").Fact<import("../types.js").HookIdentity>, nativeCwd: string|null,
 *  tool: null|{display: NonNullable<import("../types.js").HookEvent["tool"]>, rawInput: unknown,
 *    private: {toolInput: import("../types.js").Fact<any>, command: import("../types.js").Fact<string>}}}} HookPayload */

/** @param {FieldReaders|undefined} readers @param {Record<string, any>} data */
export function readFields(readers, data) {
  return Object.fromEntries(Object.entries(readers ?? {}).map(([key, read]) => [key, read(data)]));
}

/** Shared field readers for hooks using the Claude Code and Codex payload vocabulary. */
export const standardFacts = {
  stopHookActive: (/** @type {Record<string, any>} */ data) => fact(data, 'stop_hook_active', boolean),
  child: {
    agentType: (/** @type {Record<string, any>} */ data) => fact(data, 'agent_type', smallText),
  },
  sessionStart: {
    model: (/** @type {Record<string, any>} */ data) => fact(data, 'model', smallText),
  },
};

/** @type {Record<string, HookFields>} */
export const standardHookFields = {
  SessionStart: { facts: standardFacts.sessionStart, private: { transcriptPath: (d) => fact(d, 'transcript_path', absolutePath) } },
  Stop: { facts: { stopHookActive: standardFacts.stopHookActive } },
  SubagentStart: { facts: standardFacts.child },
  SubagentStop: { facts: { stopHookActive: standardFacts.stopHookActive, ...standardFacts.child } },
  UserPromptSubmit: { private: { prompt: (d) => fact(d, 'prompt', textOf(LIMITS.prompt)) } },
  PreToolUse: { tool: true },
  PostToolUse: { tool: true, private: { durationMs: (d) => fact(d, 'duration_ms', nonnegative), toolResult: toolResultFact } },
};

/** @param {Record<string, any>} data @returns {NonNullable<HookPayload["tool"]>} */
function standardTool(data) {
  const rawInput = data.tool_input;
  /** @type {import("../types.js").Fact<string>} */
  let command = missing();
  if (Object.hasOwn(data, 'tool_input')) {
    command = object(rawInput) ? fact(rawInput, 'command', textOf(LIMITS.command)) : invalid();
  }
  return {
    display: { name: fact(data, 'tool_name', nameText), id: fact(data, 'tool_use_id', idText) },
    rawInput,
    private: { toolInput: fact(data, 'tool_input', toolInputObject), command },
  };
}

/** @param {string} harness @param {string} nativeEvent @param {Record<string, any>} data
 * @param {boolean} hasTool @param {import("../types.js").Adapter["workerIdOf"]} workerIdOf @returns {HookPayload} */
export function standardHookPayload(harness, nativeEvent, data, hasTool, workerIdOf) {
  if (Object.hasOwn(data, 'hook_event_name') && data.hook_event_name !== nativeEvent.split(':')[0]) reject('native event does not match argv');
  const identity = standardIdentity(harness, workerIdOf, nativeEvent, data);
  if (!absolutePath(data.cwd)) reject('native input requires an absolute cwd');
  return { identity, nativeCwd: data.cwd, tool: hasTool ? standardTool(data) : null };
}
