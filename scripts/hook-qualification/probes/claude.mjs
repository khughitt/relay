// @ts-check
// Claude Code live probes for cli.mjs: a real session against the local Messages stub, interactive in a
// private tmux server, or as `-p` turns through the print driver for the probes that define `print`.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { delay, harnessPath, liveEnvironment, seedClaudeHome, shellQuote, startStubModel, versionIn } from '../live.mjs';

/** The hook kind each installer binding dispatches. */
export const KINDS = { SessionStart: 'session-start', UserPromptSubmit: 'prompt', PreToolUse: 'before-tool', 'Notification:idle_prompt': 'needs-input',
  'Notification:permission_prompt': 'needs-approval', Stop: 'turn-end', StopFailure: 'turn-error', SessionEnd: 'session-end' };
const ALL = Object.values(KINDS);
// Claude Code -p shows no idle or permission prompt, so print mode never dispatches these kinds.
const PRINT = ALL.filter((kind) => kind !== 'needs-input' && kind !== 'needs-approval');
const native = (/** @type {any} */ ctx, /** @type {string} */ label) => [ctx.node, ctx.sub, ctx.dirs.native, 'native', label].map(shellQuote).join(' ');
const sleeper = (/** @type {any} */ ctx, /** @type {string} */ label, /** @type {number} */ seconds) => [ctx.node, ctx.sub, ctx.dirs.native, 'sleep', label, String(seconds)].map(shellQuote).join(' ');

/** @param {any} ctx */
async function ready(ctx) { await ctx.terminal.waitFor('prompt ready', ctx.has('for shortcuts'), 60000); await ctx.terminal.snapshot('start'); }
/** @param {any} ctx */
async function exit(ctx) { await ctx.terminal.waitFor('prompt ready', ctx.has('for shortcuts'), 120000); await ctx.terminal.submit('/exit'); }
/** Approve the native permission dialog once relay's observer (when wired) has seen it. @param {any} ctx @param {boolean} observed */
async function approve(ctx, observed) {
  await ctx.terminal.waitFor('permission prompt', ctx.has('Do you want to proceed'), 90000); await ctx.terminal.snapshot('permission');
  if (observed) await ctx.terminal.waitFor('permission notification', ctx.seen(/-needs-approval-/), 60000);
  await ctx.terminal.keys('Enter');
}

/** @param {string} mode @returns {any} */
const outer = (mode) => ({
  harnessTimeoutSeconds: mode === 'timeout' ? 3 : undefined,
  killAfterMs: mode === 'kill' ? 1000 : undefined,
  subscribers: () => [
    { name: 'hang-guard-prompt', role: 'guard', kinds: ['prompt'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-guard-tool', role: 'guard', kinds: ['before-tool'], tools: ['Bash'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-guard-stop', role: 'guard', kinds: ['turn-end'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-notice', role: 'notice', kinds: ['session-start'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-obs', role: 'observer', kinds: ['needs-input', 'needs-approval', 'turn-error', 'session-end'], mode: ['hang', '30'], timeoutMs: 15000 },
  ],
  replies: (/** @type {any} */ ctx) => [{ tool: 'Bash', input: { command: `touch outer-${ctx.marker}.txt`, description: 'probe outer' } }, { text: 'outer turn done' }, { error: 400 }],
  expect: (/** @type {any} */ ctx) => ({ outer: { mode, file: `outer-${ctx.marker}.txt`, maxLifetimeMs: mode === 'timeout' ? 5000 : 3000,
    events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'] } }),
  print: {
    args: ['--allowedTools', 'Bash'],
    turns: (/** @type {any} */ ctx) => [{ prompt: `probe outer ${ctx.marker}: run the command` }, { prompt: `probe outer error ${ctx.marker}`, resume: true, allowFailure: true }],
    expect: (/** @type {any} */ ctx) => ({ outer: { mode, file: `outer-${ctx.marker}.txt`, maxLifetimeMs: mode === 'timeout' ? 5000 : 3000,
      events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'StopFailure', 'SessionEnd'] } }),
  },
  async flow(/** @type {any} */ ctx) {
    await ready(ctx);
    await ctx.terminal.submit(`probe outer ${ctx.marker}: run the command`);
    await approve(ctx, true);
    await ctx.terminal.waitFor('turn done', ctx.has('outer turn done'), 90000); await ctx.terminal.snapshot('turn');
    await ctx.terminal.waitFor('idle notification dispatched', ctx.seen(/-needs-input-/), 300000);
    await ctx.terminal.waitFor('prompt ready after turn', ctx.has('for shortcuts'), 120000);
    await ctx.terminal.submit(`probe outer error ${ctx.marker}`);
    await delay(25000); await ctx.terminal.snapshot('error');
    await exit(ctx);
  },
});

/** @type {Record<string, any>} */
export const PROBES = {
  delivery: {
    subscribers: (/** @type {any} */ ctx) => [
      { name: 'ss-notice', role: 'notice', kinds: ['session-start'], mode: ['notice', '10000', `SS${ctx.marker}`] },
      { name: 'ups-notice', role: 'notice', kinds: ['prompt'], mode: ['notice', '10000', `UPS${ctx.marker}`] },
      { name: 'ups-guard', role: 'guard', kinds: ['prompt'], mode: ['guard', 'blockme'] },
      { name: 'pre-guard', role: 'guard', kinds: ['before-tool'], tools: ['Bash'], mode: ['guard', 'denyme', '10000', `PRE${ctx.marker}`] },
      { name: 'stop-guard', role: 'guard', kinds: ['turn-end'], mode: ['guard', 'zzz-never'] },
      { name: 'obs', role: 'observer', kinds: ALL, mode: ['observe'] },
    ],
    replies: (/** @type {any} */ ctx) => [{ tool: 'Bash', input: { command: `touch allowme-${ctx.marker}.txt`, description: 'probe allow' } },
      { tool: 'Bash', input: { command: `touch denyme-${ctx.marker}.txt`, description: 'probe deny' } }, { text: 'probe turn done' }, { error: 400 }],
    expect: (/** @type {any} */ ctx) => ({
      contexts: [{ label: 'SessionStart', marker: `SS${ctx.marker}`, size: 10000 }, { label: 'UserPromptSubmit', marker: `UPS${ctx.marker}`, size: 10000 },
        { label: 'PreToolUse', marker: `PRE${ctx.marker}`, size: 10000 }],
      blocked: { prompt: `blockme please ${ctx.marker}` }, toolAllow: { file: `allowme-${ctx.marker}.txt` }, toolDeny: { word: 'denyme', file: `denyme-${ctx.marker}.txt` }, observed: ALL }),
    print: {
      args: ['--allowedTools', 'Bash'],
      turns: (/** @type {any} */ ctx) => [{ prompt: `probe one ${ctx.marker}: run the allow command, then the deny command` },
        { prompt: `blockme please ${ctx.marker}`, resume: true, allowFailure: true },
        { prompt: `probe three ${ctx.marker}: fail this request`, resume: true, allowFailure: true }],
      expect: (/** @type {any} */ ctx) => ({
        contexts: [{ label: 'SessionStart', marker: `SS${ctx.marker}`, size: 10000 }, { label: 'UserPromptSubmit', marker: `UPS${ctx.marker}`, size: 10000 },
        { label: 'PreToolUse', marker: `PRE${ctx.marker}`, size: 10000 }],
        blocked: { prompt: `blockme please ${ctx.marker}` }, toolAllow: { file: `allowme-${ctx.marker}.txt` }, toolDeny: { word: 'denyme', file: `denyme-${ctx.marker}.txt` }, observed: PRINT }),
    },
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe one ${ctx.marker}: run the allow command, then the deny command`);
      await approve(ctx, true);
      await ctx.terminal.waitFor('turn done', ctx.has('probe turn done'), 60000); await ctx.terminal.snapshot('turn');
      await ctx.terminal.waitFor('idle notification', ctx.seen(/-needs-input-/), 300000); await ctx.terminal.snapshot('idle');
      await ctx.terminal.submit(`blockme please ${ctx.marker}`);
      await ctx.terminal.waitFor('prompt blocked', ctx.has('blocked by hook'), 30000); await ctx.terminal.snapshot('blocked');
      await ctx.terminal.keys('C-u'); await delay(1000);
      await ctx.terminal.waitFor('prompt ready', ctx.has('for shortcuts'), 30000);
      await ctx.terminal.submit(`probe three ${ctx.marker}: fail this request`);
      await ctx.terminal.waitFor('turn error observed', ctx.seen(/-turn-error-/), 90000); await delay(2000); await ctx.terminal.snapshot('error');
      await exit(ctx);
    },
  },
  'stop-retry': {
    subscribers: () => [
      { name: 'stop-guard', role: 'guard', kinds: ['turn-end'], mode: [], command: 'relay-probe-missing' },
      { name: 'obs', role: 'observer', kinds: ['turn-end'], mode: ['observe'] },
    ],
    natives: (/** @type {any} */ ctx) => ({ Stop: [{ command: native(ctx, 'Stop') }] }),
    replies: () => [{ text: 'first answer' }, { text: 'second answer after the refused stop' }, { text: 'unexpected third answer' }],
    expect: () => ({ retry: [{ event: 'Stop', reason: 'EXECUTABLE_NOT_FOUND', turns: 1 }], requests: { exact: 2 } }),
    print: { args: [], turns: (/** @type {any} */ ctx) => [{ prompt: `probe stop retry ${ctx.marker}` }],
      expect: () => ({ retry: [{ event: 'Stop', reason: 'EXECUTABLE_NOT_FOUND', turns: 1 }], requests: { exact: 2 } }) },
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe stop retry ${ctx.marker}`);
      await ctx.terminal.waitFor('second answer', ctx.has('second answer after the refused stop'), 60000);
      await delay(5000); await ctx.terminal.snapshot('retry');
      await exit(ctx);
    },
  },
  'outer-timeout': outer('timeout'),
  'outer-kill': outer('kill'),
  schedule: {
    relay: false,
    subscribers: () => [],
    natives: (/** @type {any} */ ctx) => Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop'].map((event) =>
      [event, ['a', 'b'].map((label) => ({ ...(event === 'PreToolUse' ? { matcher: '*' } : {}), command: sleeper(ctx, label, 2) }))])),
    replies: (/** @type {any} */ ctx) => [{ tool: 'Bash', input: { command: `touch schedule-${ctx.marker}.txt`, description: 'probe schedule' } }, { text: 'schedule turn done' }],
    expect: () => ({ schedule: { events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop'], labels: ['a', 'b'], holdMs: 2000 } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe schedule ${ctx.marker}: run the command`);
      await approve(ctx, false);
      await ctx.terminal.waitFor('turn done', ctx.has('schedule turn done'), 90000);
      await delay(4000); await ctx.terminal.snapshot('turn');
      await exit(ctx);
    },
  },
};

/** @param {any} ctx */
export async function prepare(ctx) {
  const { root, dirs, harnessBin, settings, owner, definition } = ctx;
  const executable = harnessPath(harnessBin, 'claude');
  const stub = await startStubModel({ runDir: root, replies: definition.replies(ctx) });
  owner.onAbort(() => { void stub.stop(); });
  try {
    const home = join(root, 'home');
    seedClaudeHome(home, dirs.work);
    writeFileSync(join(home, '.claude/settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    const env = { ...liveEnvironment({ home, port: stub.port, terminal: true }), RELAY_STATE_DIR: dirs.state };
    const reported = await owner.run(executable, ['--version'], { cwd: dirs.work, env, timeout: 10000 });
    if (reported.code !== 0) throw new Error(`claude --version failed: ${reported.stderr}`);
    const version = versionIn(reported.stdout);
    if (!version) throw new Error(`claude --version printed no version: ${reported.stdout.trim()}`);
    const common = ['--setting-sources', 'user', '--model', 'claude-haiku-5-5'];
    const command = ['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable, ...common, '--permission-mode', 'default'].map(shellQuote).join(' ');
    // printArgs: what every `-p` turn of a print-mode probe passes before the probe's own arguments.
    return { version, command, executable, env, printArgs: common, stop: () => stub.stop() };
  } catch (error) {
    await stub.stop();
    throw error;
  }
}
