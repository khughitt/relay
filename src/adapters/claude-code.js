// @ts-check
import { createAdapter } from './create-adapter.js';
import { encodeStandardReply } from './reply.js';
import { VERSION_COMM } from './ancestry.js';
import { absolutePath, boolean, bytes, fact, idText, LIMITS, nonnegative, object, smallText, standardFacts,
  standardHookFields, textOf, valid } from './hook-fields.js';

/** @type {import("../types.js").Adapter["events"]} */
const events = Object.freeze({
  'SessionStart': Object.freeze({ kind: 'session-start', level: 'idle' }),
  'UserPromptSubmit': Object.freeze({ kind: 'prompt', level: 'working' }),
  'PreToolUse': Object.freeze({ kind: 'before-tool', level: 'working' }),
  'Stop': Object.freeze({ kind: 'turn-end', level: 'done' }),
  'SessionEnd': Object.freeze({ kind: 'session-end', level: null }),
  'Notification:idle_prompt': Object.freeze({ kind: 'needs-input', level: 'needs-input' }),
  'Notification:permission_prompt': Object.freeze({ kind: 'needs-approval', level: 'needs-approval' }),
  'StopFailure': Object.freeze({ kind: 'turn-error', level: 'error' }),
});
// Hook kinds for subscribers. registry marks events that publish through the table above;
// the others are policy metadata with no registry effect. See docs/adapters.md ("Hook events").
/** @type {import("../types.js").Adapter["hookEvents"]} */
const hookEvents = Object.freeze({
  'SessionStart': Object.freeze({ kind: 'session-start', registry: true }),
  'UserPromptSubmit': Object.freeze({ kind: 'prompt', registry: true }),
  'PreToolUse': Object.freeze({ kind: 'before-tool', registry: true }),
  'Stop': Object.freeze({ kind: 'turn-end', registry: true }),
  'SessionEnd': Object.freeze({ kind: 'session-end', registry: true }),
  'Notification:idle_prompt': Object.freeze({ kind: 'needs-input', registry: true }),
  'Notification:permission_prompt': Object.freeze({ kind: 'needs-approval', registry: true }),
  'StopFailure': Object.freeze({ kind: 'turn-error', registry: true }),
  'PostToolUse': Object.freeze({ kind: 'after-tool', registry: false }),
  'PostToolUseFailure': Object.freeze({ kind: 'tool-error', registry: false }),
  'SubagentStart': Object.freeze({ kind: 'child-start', registry: false }),
  'SubagentStop': Object.freeze({ kind: 'child-stop', registry: false }),
  'PostModelSwitch': Object.freeze({ kind: 'model-change', registry: false }),
  'PreCompact': Object.freeze({ kind: 'compact-start', registry: false }),
  'PostCompact': Object.freeze({ kind: 'compact-end', registry: false }),
});
// See docs/adapters.md ("Claude Code Stop background_tasks reduction"): agents hand work
// back to the session; shells and monitors resume it when they finish. The idle prompt,
// the only needs-input level here, follows every ended turn so it keeps the prior state.
/** @type {import("../types.js").Adapter["reduceState"]} */
function reduceState(level, previous, { background } = {}) {
  if (level === 'done') {
    if ((background?.agents ?? 0) > 0) return 'working';
    if ((background?.other ?? 0) > 0) return 'idle';
  }
  if (level === 'needs-input') return previous ?? 'idle';
  return level;
}
// See docs/adapters.md ("Claude Code Stop background_tasks reduction"): Claude Code 2.1.302 label map.
const AGENT_TYPES = new Set(['subagent', 'workflow', 'teammate', 'cloud session']);
const WAIT_TYPES = new Set(['shell', 'monitor']);
const IN_FLIGHT = new Set(['running', 'pending']);
/** @param {Record<string, any>} data @param {string} nativeEvent @returns {import("../types.js").Background|null|undefined} */
function backgroundOf(data, nativeEvent) {
  if (nativeEvent !== 'Stop' || !Object.hasOwn(data, 'background_tasks')) return undefined;
  const list = data.background_tasks;
  if (!Array.isArray(list) || !list.every((entry) => entry !== null && typeof entry === 'object'
      && !Array.isArray(entry) && typeof entry.type === 'string' && typeof entry.status === 'string')) return null;
  return summarizeBackground(list);
}

/** @param {{type: string, status: string}[]} list */
function summarizeBackground(list) {
  const background = { agents: 0, other: 0 };
  for (const entry of list) {
    if (!IN_FLIGHT.has(entry.status)) continue;
    if (AGENT_TYPES.has(entry.type)) background.agents++;
    else if (WAIT_TYPES.has(entry.type)) background.other++;
  }
  return background;
}
// Reply channels verified against the Claude hooks reference on 2026-09-17: PreToolUse,
// UserPromptSubmit and Stop block; only the first two carry additionalContext.
/** @type {Readonly<Record<string, import("../types.js").Capability>>} */
const replies = Object.freeze({
  // SessionStart context: hookSpecificOutput.additionalContext (hooks reference); live delivery is qualified separately.
  'SessionStart': Object.freeze({ refuse: false, context: true }),
  'UserPromptSubmit': Object.freeze({ refuse: true, context: true }),
  'PreToolUse': Object.freeze({ refuse: true, context: true }),
  'Stop': Object.freeze({ refuse: true, context: false }),
});
// Documented outer hook timeouts in milliseconds; SessionEnd shares a 1.5 s budget that a
// per-hook timeout may raise to 60 s.
/** @type {import("../types.js").Adapter["outerTimeouts"]} */
const outerTimeouts = Object.freeze({ default: 600000, UserPromptSubmit: 30000, SessionEnd: 1500, max: Object.freeze({ SessionEnd: 60000 }) });
/** @param {string} nativeEvent @param {import("../types.js").Reply} reply */
const encodeReply = (nativeEvent, reply) => encodeStandardReply(nativeEvent, reply, replies[nativeEvent]);
// The native installer runs every version as …/claude/versions/<version>, so a background
// session's own process is named after its version. The daemon and the pty host share that
// executable and never fire a hook; landing on one means an unmeasured shape, so null.
/** @param {number} pid @param {(pid: number) => string[]} argvOf */
function roleOf(pid, argvOf) {
  const role = argvOf(pid)[1];
  return role === 'daemon' || role === 'bg-pty-host' ? role : 'session';
}
/** A Claude Code process: `claude`, or a versioned binary under claude/versions/. */
/** @type {import("../types.js").Adapter["isHarness"]} */
const isHarness = (row, { executableOf }) => row.comm === 'claude'
  || (VERSION_COMM.test(row.comm) && executableOf(row.pid).endsWith(`/claude/versions/${row.comm}`));

const STOP_LIMITS = { backgroundTasks: 1024, backgroundText: 256, crons: 128, cronPrompt: 8192, cronsBytes: 1024 * 1024 };
/** @param {unknown} v */
const backgroundList = (v) => Array.isArray(v) && v.length <= STOP_LIMITS.backgroundTasks
  && v.every((e) => object(e) && textOf(STOP_LIMITS.backgroundText)(e.type) && textOf(STOP_LIMITS.backgroundText)(e.status));
/** @param {Record<string, any>[]} v */
const projectBackground = (v) => v.map(({ type, status }) => ({ type, status }));
/** @param {unknown} v */
function cronList(v) {
  if (!Array.isArray(v) || v.length > STOP_LIMITS.crons || !v.every((e) => object(e) && idText(e.id) && textOf(STOP_LIMITS.cronPrompt)(e.prompt))) return false;
  return bytes(JSON.stringify(projectCrons(v))) <= STOP_LIMITS.cronsBytes;
}
/** @param {Record<string, any>[]} v */
const projectCrons = (v) => v.map(({ id, prompt }) => ({ id, prompt }));

/** @type {Record<string, import("./hook-fields.js").HookFields>} */
const hookFields = {
  ...standardHookFields,
  SessionStart: { ...standardHookFields.SessionStart, private: {
    ...standardHookFields.SessionStart.private, scratchpadDir: (d) => fact(d, 'scratchpad_dir', absolutePath),
  } },
  Stop: { ...standardHookFields.Stop, private: {
    backgroundTasks: (d) => fact(d, 'background_tasks', backgroundList, projectBackground),
    sessionCrons: (d) => fact(d, 'session_crons', cronList, projectCrons),
  } },
  SubagentStart: { facts: { childId: (d) => fact(d, 'agent_id', idText), ...standardFacts.child } },
  SubagentStop: { facts: {
    stopHookActive: standardFacts.stopHookActive, childId: (d) => fact(d, 'agent_id', idText), ...standardFacts.child,
  } },
  // A subagent's tool call carries the root's session_id and its own agent_id; a root call carries no agent_id.
  PreToolUse: { ...standardHookFields.PreToolUse, facts: { childId: (d) => fact(d, 'agent_id', idText) } },
  PostToolUseFailure: { tool: true, private: {
    durationMs: (d) => fact(d, 'duration_ms', nonnegative),
    failure: (d) => valid({ error: fact(d, 'error', textOf(LIMITS.error)), isInterrupt: fact(d, 'is_interrupt', boolean) }),
  } },
  PostModelSwitch: { facts: {
    fromModel: (d) => fact(d, 'from_model', smallText), toModel: (d) => fact(d, 'to_model', smallText),
  }, private: { scratchpadDir: (d) => fact(d, 'scratchpad_dir', absolutePath) } },
  PreCompact: { facts: { compactionTrigger: (d) => fact(d, 'trigger', smallText) } },
  PostCompact: { facts: { compactionTrigger: (d) => fact(d, 'trigger', smallText) } },
};

// A background session's terminal belongs to its hosting process.
export const adapter = createAdapter('claude-code', {
  events, hookEvents, replies, outerTimeouts, encodeReply, reduceState, backgroundOf, isHarness, roleOf, hookFields,
  isTerminal: (row, parent, readers) => row.comm === 'claude' || (isHarness(row, readers)
    && (parent === undefined || roleOf(parent.pid, readers.argvOf) === 'session')),
  backgroundForHook: (tasks) => {
    if (!tasks || tasks.status === 'missing') return undefined;
    return tasks.status === 'invalid' ? null : summarizeBackground(tasks.value);
  },
});
