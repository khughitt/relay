// @ts-check
import { basename, dirname, isAbsolute } from 'node:path';
import { createAdapter } from './create-adapter.js';
import { absolutePath, boolean, count, fact, idText, invalid, LIMITS, missing, nameText, object, reject, smallText,
  textOf, valid, withinToolInputBounds } from './hook-fields.js';
import { relayError } from '../protocol.js';

/** @type {import("../types.js").Adapter["events"]} */
const events = Object.freeze({
  'SessionStart': Object.freeze({ kind: 'session-start', level: 'idle' }),
  'PreToolUse': Object.freeze({ kind: 'before-tool', level: 'working' }),
  'Stop': Object.freeze({ kind: 'turn-end', level: 'done' }),
});
// Hook kinds for subscribers. PreInvocation stays absent until a native field fixture exists.
/** @type {import("../types.js").Adapter["hookEvents"]} */
const hookEvents = Object.freeze({
  'SessionStart': Object.freeze({ kind: 'session-start', registry: true }),
  'PreToolUse': Object.freeze({ kind: 'before-tool', registry: true }),
  'Stop': Object.freeze({ kind: 'turn-end', registry: true }),
});
// agy replies (agy 1.4.12 evidence; installed-version qualification is separate): PreToolUse refuses
// with {"decision":"deny"}; Stop holds the turn with {"decision":"continue","reason"} on exit 0;
// SessionStart and PreInvocation inject context as one systemMessage step. PreInvocation has no
// decoder yet, so only its encoding exists.
/** @type {Readonly<Record<string, import("../types.js").Capability>>} */
const replies = Object.freeze({
  'PreToolUse': Object.freeze({ refuse: true, context: false }),
  'Stop': Object.freeze({ refuse: true, context: false }),
  'SessionStart': Object.freeze({ refuse: false, context: true }),
  'PreInvocation': Object.freeze({ refuse: false, context: true }),
});
// agy's documented handler default; a handler timeout raises it, so installs raise both together.
/** @type {import("../types.js").Adapter["outerTimeouts"]} */
const outerTimeouts = Object.freeze({ default: 30000, max: Object.freeze({}) });
// Allow is empty stdout (agy's no-op, so its own permission flow stays in force); never {"decision":"allow"}.
// Exit stays 0: agy reads the decision from JSON and ignored exit 2 in the probe.
// agy fails a tool call when PreToolUse hooks exit 1 (measured on agy 1.4.12), so relay failures exit 0 and report on stderr.
/** @type {0} */
const failureExitCode = 0;
/** @param {string} nativeEvent @param {import("../types.js").Reply} reply */
function encodeReply(nativeEvent, reply) {
  const capability = Object.hasOwn(replies, nativeEvent) ? replies[nativeEvent] : { refuse: false, context: false };
  if (reply.decision === 'deny') {
    if (!capability.refuse) throw relayError('UNSUPPORTED_REPLY', `${nativeEvent} has no refusal channel`);
    const decision = nativeEvent === 'Stop' ? 'continue' : 'deny';
    return { stdout: `${JSON.stringify({ decision, reason: reply.reason })}\n`, stderr: `${reply.reason}\n`, exitCode: 0 };
  }
  if (reply.context === undefined) return { stdout: '', stderr: '', exitCode: 0 };
  if (!capability.context) throw relayError('UNSUPPORTED_REPLY', `${nativeEvent} has no context channel`);
  return { stdout: `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: reply.context } }] })}\n`, stderr: '', exitCode: 0 };
}
/**
 * Extracts `<app-data>` from `<app-data>/brain/<sessionId>` in an agy hook payload.
 * @param {Buffer|string} raw
 * @param {string} sessionId
 * @returns {string|undefined}
 */
export function appDataDirFromPayload(raw, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
  let data;
  try {
    data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!object(data) || typeof data.artifactDirectoryPath !== 'string') return undefined;
  const artifactDir = data.artifactDirectoryPath;
  if (artifactDir.length === 0 || artifactDir.includes('\0') || !isAbsolute(artifactDir)) return undefined;
  if (basename(artifactDir) !== sessionId) return undefined;
  const brainDir = dirname(artifactDir);
  if (basename(brainDir) !== 'brain') return undefined;
  const appData = dirname(brainDir);
  return appData.length > 0 && isAbsolute(appData) ? appData : undefined;
}
/** Translates agy's camelCase payload into the fields parsePayload checks; returns a new object.
 * @type {NonNullable<import("../types.js").Adapter["nativeFields"]>} */
function nativeFields(data, nativeEvent) {
  /** @type {Record<string, any>} */
  const out = {};
  if (Object.hasOwn(data, 'conversationId')) out.session_id = data.conversationId;
  const first = Array.isArray(data.workspacePaths) ? data.workspacePaths[0] : undefined;
  if (typeof first === 'string' && !first.includes('\0') && isAbsolute(first)) out.cwd = first;
  if (nativeEvent === 'Stop' && Object.hasOwn(data, 'executionNum')) {
    const n = data.executionNum;
    if (!Number.isSafeInteger(n) || n < 0) throw relayError('INVALID_INPUT', 'invalid executionNum');
    out.stop_hook_active = n > 0;
  }
  const call = data.toolCall;
  if (nativeEvent === 'PreToolUse' && object(call) && typeof call.name === 'string') {
    const tool = projectToolCall(call.name, call.args);
    out.tool_name = tool.name;
    out.tool_input = tool.input;
  }
  return out;
}
// agy's toolCall as relay's tool: run_command becomes Bash with { command: CommandLine };
// every other tool keeps its own name and argument object ({} when absent).
/** @param {string} name @param {unknown} args @returns {{name: string, input: Record<string, any>}} */
function projectToolCall(name, args) {
  return { name: name === 'run_command' ? 'Bash' : name,
    input: name === 'run_command' && object(args) && typeof args.CommandLine === 'string' ? { command: args.CommandLine } : object(args) ? args : {} };
}
/** @param {import("../types.js").ProcessRow} row */
const isHarness = (row) => row.comm === 'agy';

/** @type {Record<string, import("./hook-fields.js").HookFields>} */
const hookFields = {
  PreToolUse: { tool: true },
  SessionStart: { private: { transcriptPath: (d) => fact(d, 'transcriptPath', absolutePath) } },
  Stop: { facts: {
    terminationReason: (d) => fact(d, 'terminationReason', smallText),
    executionNum: (d) => fact(d, 'executionNum', count),
    fullyIdle: (d) => fact(d, 'fullyIdle', boolean),
  } },
};

/** @param {Record<string, any>} data @returns {NonNullable<import("./hook-fields.js").HookPayload["tool"]>} */
function hookTool(data) {
  const { toolCall } = data;
  if (!object(toolCall) || !nameText(toolCall.name)) reject('invalid native tool fields');
  const { name, args } = toolCall;
  const withinBounds = withinToolInputBounds(object(args) ? args : {});
  const projected = projectToolCall(name, args);
  return {
    display: { name: valid(projected.name), id: missing() },
    rawInput: projected.input,
    private: {
      toolInput: withinBounds ? valid(projected.input) : invalid(),
      command: name === 'run_command' && object(args) ? fact(args, 'CommandLine', textOf(LIMITS.command)) : missing(),
    },
  };
}

/** @param {string} nativeEvent @param {Record<string, any>} data @param {boolean} hasTool @returns {import("./hook-fields.js").HookPayload} */
function hookPayload(nativeEvent, data, hasTool) {
  const identity = fact(data, 'conversationId', idText, (sessionId) => ({ agentId: `agy:${sessionId}`, sessionId }));
  const workspace = Array.isArray(data.workspacePaths) ? data.workspacePaths[0] : undefined;
  const nativeCwd = absolutePath(workspace) ? workspace : null;
  if (nativeEvent === 'Stop') return { identity, nativeCwd, tool: null };
  if (identity.status !== 'valid') reject('native input requires a conversation id');
  const tool = hasTool ? hookTool(data) : null;
  if (nativeCwd === null) reject('native input requires an absolute cwd');
  return { identity, nativeCwd, tool };
}

export const adapter = createAdapter('agy', {
  events, hookEvents, replies, outerTimeouts, encodeReply, isHarness, failureExitCode, nativeFields, hookFields, hookPayload,
  stopFlagOf: ({ executionNum }) => executionNum?.status === 'valid' ? valid(executionNum.value > 0) : executionNum,
});
