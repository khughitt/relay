// @ts-check
// Codex live probes for cli.mjs: a real session against the scripted local Responses provider
// (scripts/codex-question/provider.mjs), interactive in a private tmux server, or as `codex exec` turns
// through the Codex print driver for the probes that define `print`. The private CODEX_HOME holds only the
// probe's config and hooks.json, and --dangerously-bypass-hook-trust runs those scratch hooks without
// persisting trust. codex exec rejects every approval request and ends when the parent's turn ends, so
// print programs elicit PermissionRequest with a separate escalated command (`ask`) and wait on a spawned
// child (wait_agent) before ending the parent turn.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { delay, harnessPath, shellQuote, spawnedAgent } from '../live.mjs';
import { assistantMessage, completed, functionCall, responseCreated, startScriptedProvider } from '../../codex-question/provider.mjs';
import { probeEnvironment } from '../../codex-question/private-server.mjs';

/** The hook kind each installer binding dispatches. */
export const KINDS = { SessionStart: 'session-start', SubagentStart: 'child-start', UserPromptSubmit: 'prompt', PreToolUse: 'before-tool',
  PermissionRequest: 'needs-approval', Stop: 'turn-end', SubagentStop: 'child-stop', SessionEnd: 'session-end' };
const native = (/** @type {any} */ ctx, /** @type {string} */ label) => [ctx.node, ctx.sub, ctx.dirs.native, 'native', label].map(shellQuote).join(' ');
const sleeper = (/** @type {any} */ ctx, /** @type {string} */ label, /** @type {number} */ seconds) => [ctx.node, ctx.sub, ctx.dirs.native, 'sleep', label, String(seconds)].map(shellQuote).join(' ');
// Codex SessionEnd admits one observer of at most 50 ms at its 3 s cap, so it gets the shell recorder.
const quickEnd = { name: 'end-obs', role: 'observer', kinds: ['session-end'], mode: ['session-end-SessionEnd'], command: 'relay-probe-quick', timeoutMs: 50 };

/**
 * One reply program for parent and child agents, routed by content: a child's input carries CHILD-TASK,
 * the parent's latest user text names the probe step, and a stop refusal's continuation is the newest
 * input item. Each step returns the provider's event list. `ask` is a command requested with escalation
 * before `allow` (print mode: exec rejects it, so it elicits PermissionRequest without running); in print
 * mode (`ctx.mode`) the parent waits on its spawned child before answering.
 * @param {any} ctx @param {{ask?: string, allow?: string, deny?: string, escalate?: boolean, done?: string}} tool
 */
export function router(ctx, tool) {
  const M = ctx.marker;
  let n = 0;
  return (/** @type {any} */ r, /** @type {any} */ body) => {
    n++;
    const say = (/** @type {string} */ text) => [responseCreated(`r${n}`), assistantMessage(`m${n}`, text), completed(`r${n}`)];
    const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) => {
      const found = r.toolNames.find((/** @type {any} */ t) => t.name === name);
      return found ? [responseCreated(`r${n}`), functionCall(id, name, args, found.namespace ?? undefined), completed(`r${n}`)] : say(`no ${name} tool`);
    };
    const answered = (/** @type {string} */ id) => r.functionCallOutputs.some((/** @type {any} */ o) => o.callId === id);
    // A stop refusal comes back as the newest user message, wrapped in <hook_prompt>; route on the prompt before it.
    const refused = JSON.stringify(body?.input?.at(-1) ?? '').includes('EXECUTABLE_NOT_FOUND');
    const last = r.userTexts.filter((/** @type {string} */ t) => !t.startsWith('<hook_prompt')).at(-1) ?? '';
    if (r.userTexts.some((/** @type {string} */ t) => t.includes(`CHILD-TASK ${M}`))) return say(refused ? 'child second answer' : 'child task done');
    if (last.includes(`probe child ${M}`)) {
      if (!answered(`spawn-${M}`)) return call(`spawn-${M}`, 'spawn_agent', { message: `CHILD-TASK ${M}: reply and stop` });
      if (ctx.mode === 'print' && !answered(`wait-${M}`)) return call(`wait-${M}`, 'wait_agent', { targets: [spawnedAgent(r, `spawn-${M}`)], timeout_ms: 120000 });
      return say(refused ? 'parent second answer' : 'parent spawn done');
    }
    if (last.includes(`probe stop retry ${M}`)) return say(refused ? 'second answer after the refused stop' : 'first answer');
    if (tool.allow && last.includes(`run the`)) {
      if (tool.ask && !answered(`ask-${M}`)) return call(`ask-${M}`, 'exec_command', { cmd: tool.ask, sandbox_permissions: 'require_escalated', justification: 'probe' });
      if (!answered(`allow-${M}`)) return call(`allow-${M}`, 'exec_command', { cmd: tool.allow, ...(tool.escalate ? { sandbox_permissions: 'require_escalated', justification: 'probe' } : {}) });
      if (tool.deny && !answered(`deny-${M}`)) return call(`deny-${M}`, 'exec_command', { cmd: tool.deny });
      return say(tool.done ?? 'probe turn done');
    }
    return say('probe reply');
  };
}

/** @param {any} ctx */
async function ready(ctx) { await ctx.terminal.waitFor('prompt ready', ctx.has('for shortcuts'), 60000); await ctx.terminal.snapshot('start'); }
/** @param {any} ctx */
async function exit(ctx) { await ctx.terminal.waitFor('prompt ready', ctx.has('for shortcuts'), 120000); await ctx.terminal.submit('/quit'); }
/** @param {any} ctx @param {boolean} observed */
async function approve(ctx, observed) {
  await ctx.terminal.waitFor('approval prompt', ctx.has('Would you like to run'), 90000); await ctx.terminal.snapshot('approval');
  if (observed) await ctx.terminal.waitFor('approval observed', ctx.seen(/-needs-approval-/), 60000);
  await ctx.terminal.keys('Enter');
}
/** @param {any} ctx @param {string} done */
async function child(ctx, done) {
  await ctx.terminal.submit(`probe child ${ctx.marker}: spawn a child`);
  await ctx.terminal.waitFor('parent turn after spawn', ctx.has(done), 120000);
  await ctx.terminal.snapshot('child');
}

/** @param {any} ctx @param {string} mode */
const outerExpect = (ctx, mode) => ({ outer: { mode, file: `outer-${ctx.marker}.txt`, maxLifetimeMs: mode === 'timeout' ? 5000 : 3000,
  events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd'] } });

/** @param {string} mode @returns {any} */
const outer = (mode) => ({
  harnessTimeoutSeconds: mode === 'timeout' ? 3 : undefined,
  killAfterMs: mode === 'kill' ? 1000 : undefined,
  subscribers: () => [
    { name: 'hang-guard-prompt', role: 'guard', kinds: ['prompt'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-guard-tool', role: 'guard', kinds: ['before-tool'], tools: ['Bash'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-guard-stop', role: 'guard', kinds: ['turn-end'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-notice', role: 'notice', kinds: ['session-start'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-obs', role: 'observer', kinds: ['needs-approval', 'child-start', 'child-stop'], mode: ['hang', '30'], timeoutMs: 15000 },
    quickEnd,
  ],
  router: (/** @type {any} */ ctx) => router(ctx, ctx.mode === 'print'
    ? { ask: `touch outer-ask-${ctx.marker}.txt`, allow: `touch outer-${ctx.marker}.txt`, done: 'outer turn done' }
    : { allow: `touch outer-${ctx.marker}.txt`, escalate: true, done: 'outer turn done' }),
  expect: (/** @type {any} */ ctx) => outerExpect(ctx, mode),
  print: {
    args: [],
    turns: (/** @type {any} */ ctx) => [{ prompt: `probe outer ${ctx.marker}: run the command` }, { prompt: `probe child ${ctx.marker}: spawn a child`, resume: true }],
    expect: (/** @type {any} */ ctx) => outerExpect(ctx, mode),
  },
  async flow(/** @type {any} */ ctx) {
    await ready(ctx);
    await ctx.terminal.submit(`probe outer ${ctx.marker}: run the command`);
    await approve(ctx, true);
    await ctx.terminal.waitFor('turn done', ctx.has('outer turn done'), 120000); await ctx.terminal.snapshot('turn');
    await child(ctx, 'parent spawn done');
    await ctx.terminal.waitFor('child stop dispatched', ctx.seen(/-child-stop-SubagentStop/), 120000);
    await delay(mode === 'timeout' ? 6000 : 3000);
    await exit(ctx);
  },
});

/** @param {any} ctx */
const deliveryExpect = (ctx) => ({
  contexts: [{ label: 'SessionStart', marker: `SS${ctx.marker}`, size: 10000 }, { label: 'UserPromptSubmit', marker: `UPS${ctx.marker}`, size: 10000 },
    { label: 'PreToolUse', marker: `PRE${ctx.marker}`, size: 10000 }],
  blocked: { prompt: `blockme please ${ctx.marker}` }, toolAllow: { file: `allowme-${ctx.marker}.txt` }, toolDeny: { word: 'denyme', file: `denyme-${ctx.marker}.txt` }, observed: Object.values(KINDS) });

/** @type {Record<string, any>} */
export const PROBES = {
  delivery: {
    subscribers: (/** @type {any} */ ctx) => [
      { name: 'ss-notice', role: 'notice', kinds: ['session-start'], mode: ['notice', '10000', `SS${ctx.marker}`] },
      { name: 'ups-notice', role: 'notice', kinds: ['prompt'], mode: ['notice', '10000', `UPS${ctx.marker}`] },
      { name: 'ups-guard', role: 'guard', kinds: ['prompt'], mode: ['guard', 'blockme'] },
      { name: 'pre-guard', role: 'guard', kinds: ['before-tool'], tools: ['Bash'], mode: ['guard', 'denyme', '10000', `PRE${ctx.marker}`] },
      { name: 'stop-guard', role: 'guard', kinds: ['turn-end', 'child-stop'], mode: ['guard', 'zzz-never'] },
      { name: 'obs', role: 'observer', kinds: Object.values(KINDS).filter((kind) => kind !== 'session-end'), mode: ['observe'] },
      quickEnd,
    ],
    router: (/** @type {any} */ ctx) => router(ctx, ctx.mode === 'print'
      ? { ask: `touch askme-${ctx.marker}.txt`, allow: `touch allowme-${ctx.marker}.txt`, deny: `touch denyme-${ctx.marker}.txt` }
      : { allow: `touch allowme-${ctx.marker}.txt`, escalate: true, deny: `touch denyme-${ctx.marker}.txt` }),
    expect: (/** @type {any} */ ctx) => deliveryExpect(ctx),
    print: {
      args: [],
      turns: (/** @type {any} */ ctx) => [{ prompt: `probe one ${ctx.marker}: run the allow command, then the deny command` },
        { prompt: `blockme please ${ctx.marker}`, resume: true, allowFailure: true }, { prompt: `probe child ${ctx.marker}: spawn a child`, resume: true }],
      expect: (/** @type {any} */ ctx) => deliveryExpect(ctx),
    },
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe one ${ctx.marker}: run the allow command, then the deny command`);
      await approve(ctx, true);
      await ctx.terminal.waitFor('turn done', ctx.has('probe turn done'), 90000); await ctx.terminal.snapshot('turn');
      await ctx.terminal.submit(`blockme please ${ctx.marker}`);
      await ctx.terminal.waitFor('prompt guard saw the prompt', ctx.mentions(`blockme please ${ctx.marker}`), 30000);
      await delay(3000); await ctx.terminal.snapshot('blocked');
      await ctx.terminal.keys('C-u'); await delay(500);
      await child(ctx, 'parent spawn done');
      await ctx.terminal.waitFor('child stop observed', ctx.seen(/-observe-child-stop-SubagentStop/), 60000);
      await exit(ctx);
    },
  },
  // Codex keeps hook context only up to about 2,500 tokens, estimated as UTF-8 bytes / 4: a 10,000-character
  // context in a two-byte script is twice that. This probe records what reaches the model.
  'context-bytes': {
    subscribers: (/** @type {any} */ ctx) => [
      { name: 'ss-notice', role: 'notice', kinds: ['session-start'], mode: ['notice', '10000', `SS${ctx.marker}`, 'é'] },
      { name: 'ups-notice', role: 'notice', kinds: ['prompt'], mode: ['notice', '5000', `UPS${ctx.marker}`, 'é'] },
      quickEnd,
    ],
    router: (/** @type {any} */ ctx) => router(ctx, {}),
    expect: (/** @type {any} */ ctx) => ({ contexts: [{ label: 'SessionStart', marker: `SS${ctx.marker}`, size: 10000, fill: 'é', observe: true },
      { label: 'UserPromptSubmit', marker: `UPS${ctx.marker}`, size: 5000, fill: 'é', observe: true }] }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe context ${ctx.marker}`);
      await ctx.terminal.waitFor('turn done', ctx.has('probe reply'), 60000);
      await exit(ctx);
    },
  },
  'stop-retry': {
    subscribers: () => [
      { name: 'stop-guard', role: 'guard', kinds: ['turn-end'], mode: [], command: 'relay-probe-missing' },
      { name: 'child-stop-guard', role: 'guard', kinds: ['child-stop'], mode: [], command: 'relay-probe-missing' },
      { name: 'obs', role: 'observer', kinds: ['turn-end', 'child-stop'], mode: ['observe'] },
    ],
    natives: (/** @type {any} */ ctx) => ({ Stop: [{ command: native(ctx, 'Stop') }], SubagentStop: [{ command: native(ctx, 'SubagentStop') }] }),
    router: (/** @type {any} */ ctx) => router(ctx, {}),
    expect: () => ({ retry: [{ event: 'Stop', reason: 'EXECUTABLE_NOT_FOUND', turns: 2 }, { event: 'SubagentStop', reason: 'EXECUTABLE_NOT_FOUND', turns: 1 }] }),
    print: {
      args: [],
      turns: (/** @type {any} */ ctx) => [{ prompt: `probe stop retry ${ctx.marker}` }, { prompt: `probe child ${ctx.marker}: spawn a child`, resume: true }],
      expect: () => ({ retry: [{ event: 'Stop', reason: 'EXECUTABLE_NOT_FOUND', turns: 2 }, { event: 'SubagentStop', reason: 'EXECUTABLE_NOT_FOUND', turns: 1 }] }),
    },
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe stop retry ${ctx.marker}`);
      await ctx.terminal.waitFor('second answer', ctx.has('second answer after the refused stop'), 90000);
      await delay(3000); await ctx.terminal.snapshot('retry');
      await child(ctx, 'parent second answer');
      await delay(3000);
      await exit(ctx);
    },
  },
  'outer-timeout': outer('timeout'),
  'outer-kill': outer('kill'),
  schedule: {
    relay: false,
    subscribers: () => [],
    natives: (/** @type {any} */ ctx) => Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SubagentStart', 'SubagentStop'].map((event) =>
      [event, ['a', 'b'].map((label) => ({ ...(event === 'PreToolUse' ? { matcher: '*' } : {}), command: sleeper(ctx, label, 2) }))])),
    router: (/** @type {any} */ ctx) => router(ctx, { allow: `touch schedule-${ctx.marker}.txt`, escalate: true, done: 'schedule turn done' }),
    expect: () => ({ schedule: { events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SubagentStart', 'SubagentStop'], labels: ['a', 'b'], holdMs: 2000 } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe schedule ${ctx.marker}: run the command`);
      await approve(ctx, false);
      await ctx.terminal.waitFor('turn done', ctx.has('schedule turn done'), 120000);
      await child(ctx, 'parent spawn done');
      await delay(8000);
      await exit(ctx);
    },
  },
};

/** @param {any} ctx */
export async function prepare(ctx) {
  const { root, dirs, harnessBin, settings, owner, definition } = ctx;
  const executable = harnessPath(harnessBin, 'codex');
  const route = definition.router(ctx);
  /** @type {Map<number, any>} */
  const bodies = new Map();
  const step = (/** @type {any} */ r) => route(r, bodies.get(r.index));
  const provider = await startScriptedProvider({ script: Array.from({ length: 400 }, () => step), onBody: (index, body) => {
    bodies.set(index, body);
    writeFileSync(join(dirs.requests, `${String(index).padStart(3, '0')}-responses.json`), JSON.stringify(body), { mode: 0o600 });
  } });
  owner.onAbort(() => { void provider.close().catch(() => {}); });
  try {
    const env = { ...probeEnvironment(root), RELAY_STATE_DIR: dirs.state, TERM: 'xterm-256color', LANG: 'C.UTF-8' };
    for (const dir of [env.HOME, env.CODEX_HOME, env.XDG_RUNTIME_DIR, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), [
      'model = "mock-model"', 'model_provider = "relay_scripted"', 'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"',
      'cli_auth_credentials_store = "file"',
      `[projects.${JSON.stringify(dirs.work)}]`, 'trust_level = "trusted"',
      '[model_providers.relay_scripted]', 'name = "relay scripted"', `base_url = ${JSON.stringify(provider.baseUrl)}`, 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false', 'requires_openai_auth = false',
      '[tui]', 'screen_reader_detection_done = true', 'show_tooltips = false', ''].join('\n'), { mode: 0o600 });
    writeFileSync(join(env.CODEX_HOME, 'hooks.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    const version = await owner.run(executable, ['--version'], { cwd: dirs.work, env, timeout: 10000 });
    if (version.code !== 0) throw new Error(`codex --version failed: ${version.stderr}`);
    const command = ['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable,
      '--dangerously-bypass-hook-trust', '--no-alt-screen'].map(shellQuote).join(' ');
    // printArgs: what every `codex exec` turn of a print-mode probe passes before the probe's own arguments.
    return { version: version.stdout.trim().split(/\s+/).at(-1), command, executable, env, printArgs: [], stop: () => provider.close() };
  } catch (error) {
    await provider.close().catch(() => {});
    throw error;
  }
}
