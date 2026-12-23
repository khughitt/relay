// @ts-check
// agy live probes for cli.mjs: the real agy binary (never hq's launcher), interactive in a private tmux server or, for
// the probes with a `print` program, one `agy -p` process per turn (agyPrintTurns), against the in-process Gemini stand-in (gemini-stub.mjs) that `prepare` starts and the session's `stop` ends.
// The scratch home holds only agy's settings and first-run state (scratchHome) and the probe's hooks file at
// ~/.gemini/config/hooks.json, and the environment is built key by key (agyEnvironment). Probes whose verdict
// reads relay's reply set `capture: true`, so their relay entries run behind agy-capture.mjs; the others run
// planHooks's command directly, so an outer timeout or kill reaches relay itself.
//
// A wrong value here fails closed: agy reaching no stand-in, or every request counted auxiliary, fails the delivery
// verdict, and an approval prompt never matched stops the run.
//
// The Stop probes drive turns on the run's timeline: each turn appends a driver line { source: 'driver', kind:
// 'turn', turn, at } before its prompt, and the next turn or phase swap waits until the turn is complete (a Stop's
// end line followed by no hook or model line for TURN.quietMs). A turn not complete within TURN.limitMs appends
// { source: 'driver', kind: 'timeout', turn, waitedMs, at } and the probe sends no further turn. cancel appends
// { source: 'driver', kind: 'cancel', label, at } just before each Escape. The probe CLI's own phase lines carry
// no kind. A print turn writes the same turn line and is complete when its process exits.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { delay, shellQuote, versionIn } from '../live.mjs';
import { agyHooksFile } from '../agy-hooks.mjs';
import { requestText, startGeminiStub } from './gemini-stub.mjs';

/** The hook kind each agy binding dispatches. */
export const KINDS = Object.freeze({ SessionStart: 'session-start', Stop: 'turn-end' });
/** The variable agy's Gemini provider reads its base URL from. */
export const BASE_URL_VARIABLE = 'GOOGLE_GEMINI_BASE_URL';
const DUMMY_KEY = 'relay-probe-dummy-gemini-key';
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
/** Readiness is any drawn pane after a settle delay; `/quit` ends the session; Enter accepts a run_command approval prompt. */
const TUI = Object.freeze({ settleMs: 2000, quit: '/quit', approval: /Run this command\?/ });
/** A turn is complete once a Stop's end line has had no hook or model line after it for quietMs; the driver waits limitMs at most. */
export const TURN = Object.freeze({ quietMs: 10000, limitMs: 60000 });
/** How long a cancel phase watches for Stop after its Escape. */
const CANCEL_WINDOW_MS = 15000;

/**
 * The agy binary under test: --harness-bin, else $AGY_BIN, else the path hq's launcher execs
 * (~/.local/share/agy/agy). PATH is never searched: `agy` there is hq's launcher script. A file that does
 * not start with the ELF magic is refused.
 * @param {{harnessBin?: string, env: Record<string, string|undefined>}} options @returns {string} its real path
 */
export function resolveBinary({ harnessBin, env }) {
  const chosen = harnessBin || env.AGY_BIN || (env.HOME ? join(env.HOME, '.local/share/agy/agy') : null);
  if (!chosen) throw new Error('no agy binary: pass --harness-bin, set AGY_BIN or set HOME');
  if (!existsSync(chosen)) throw new Error(`no agy binary at ${chosen}`);
  const path = realpathSync(resolve(chosen));
  const head = Buffer.alloc(4), fd = openSync(path, 'r');
  try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
  if (!head.equals(ELF)) throw new Error(`${path} is not an ELF executable; pass the binary hq's agy launcher execs, never the launcher`);
  return path;
}

/**
 * The whole agy environment: nothing else passes, so no credential, D-Bus address, XDG_RUNTIME_DIR or keyring.
 * @param {{home: string, stateDir: string, baseUrl: string}} options @returns {Record<string, string>}
 */
export function agyEnvironment({ home, stateDir, baseUrl }) {
  return { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', TERM: 'xterm-256color', RELAY_STATE_DIR: stateDir,
    GEMINI_API_KEY: DUMMY_KEY, [BASE_URL_VARIABLE]: baseUrl };
}

/**
 * The scratch home's files under ~/.gemini/antigravity-cli. The first-run state skips agy's wizard (color scheme, then
 * terms), which otherwise takes the probe's prompt; the workspace is trusted, so no trust prompt does either. agy's
 * default `auto` mode can run a command without asking, so the settings make it ask before every one.
 * @param {string} workspace the session's working directory @returns {Record<string, any>}
 */
const scratchHome = (workspace) => ({
  'settings.json': { modelProvider: 'gemini', agentMode: 'accept-edits', toolPermission: 'request-review', permissions: { ask: ['command(*)'] }, trustedWorkspaces: [workspace] },
  'cache/onboarding.json': { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true },
});

/** The probe's hooks file text, in agy's one-group shape. @param {Parameters<typeof agyHooksFile>[0]} options */
export function hooksFile(options) { return agyHooksFile(options); }

const sleeper = (/** @type {any} */ ctx, /** @type {string} */ label, /** @type {number} */ seconds) => [ctx.node, ctx.sub, ctx.dirs.native, 'sleep', label, String(seconds)].map(shellQuote).join(' ');
/** A predicate: the capture shim has recorded a reply for this event. @param {any} ctx @param {string} event */
const captured = (ctx, event) => () => existsSync(join(ctx.root, 'capture')) && readdirSync(join(ctx.root, 'capture')).some((file) => file.endsWith(`-${event}.json`));
/** A predicate: the native sleepers have logged this many entries. @param {any} ctx @param {number} count */
const slept = (ctx, count) => () => existsSync(join(ctx.dirs.native, 'schedule.jsonl'))
  && readFileSync(join(ctx.dirs.native, 'schedule.jsonl'), 'utf8').split('\n').filter(Boolean).length >= count;

/** The native PreInvocation recorder: a fresh marker per call, on the run's timeline before its reply. @param {any} ctx */
const injector = (ctx) => [ctx.node, ctx.sub, ctx.dirs.native, 'inject', 'pre', ctx.timeline].map(shellQuote).join(' ');
/** The native Stop recorder: it records agy's payload and replies with empty stdout. @param {any} ctx */
const nativeStop = (ctx) => [ctx.node, ctx.sub, ctx.dirs.native, 'native', 'Stop'].map(shellQuote).join(' ');
/** The run's timeline lines; a line that does not parse is kept as unreadable. @param {string} path @returns {any[]} */
const timelineLines = (path) => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean)
  .map((line) => { try { return JSON.parse(line); } catch { return { source: 'unreadable' }; } }) : [];
/** @param {any} ctx @param {Record<string, unknown>} fields */
const driverLine = (ctx, fields) => appendFileSync(ctx.timeline, `${JSON.stringify({ source: 'driver', ...fields, at: Date.now() })}\n`, { mode: 0o600 });

/**
 * Whether the turn whose lines start at `from` is complete at `now`: its last hook or model line is a Stop's end
 * line at least quietMs old. Guard and driver lines do not break the quiet.
 * @param {any[]} lines @param {number} from @param {number} now @param {number} quietMs
 */
export function turnComplete(lines, from, now, quietMs) {
  const last = lines.slice(from).findLast((line) => line.source === 'hook' || line.source === 'model');
  return last !== undefined && last.source === 'hook' && last.edge === 'end' && last.event === 'Stop' && now - last.at >= quietMs;
}

/**
 * Sends one turn and waits for it to complete (turnComplete, and `until` over the turn's lines when given). `during`
 * runs after the prompt is sent (an approval). Returns false, after appending a timeout line, when the turn is not
 * complete within the limit. ctx.turnTiming (tests only) overrides TURN.
 * @param {any} ctx @param {number} turn @param {string} prompt
 * @param {{during?: () => Promise<void>, until?: (lines: any[]) => boolean}} [options]
 */
async function driveTurn(ctx, turn, prompt, { during, until = () => true } = {}) {
  const { quietMs, limitMs } = { ...TURN, ...ctx.turnTiming };
  const from = timelineLines(ctx.timeline).length, started = Date.now();
  driverLine(ctx, { kind: 'turn', turn });
  await ctx.terminal.submit(prompt);
  if (during) await during();
  while (Date.now() - started < limitMs) {
    const lines = timelineLines(ctx.timeline);
    if (turnComplete(lines, from, Date.now(), quietMs) && until(lines.slice(from))) { await ctx.terminal.snapshot(`turn-${turn}`); return true; }
    await delay(Math.min(250, quietMs));
  }
  driverLine(ctx, { kind: 'timeout', turn, waitedMs: Date.now() - started });
  ctx.log(`turn ${turn} not complete within ${limitMs} ms; sending no further turn`);
  await ctx.terminal.snapshot(`turn-${turn}-timeout`);
  return false;
}

/** The conversation_id of agy's `--output-format json` envelope, or null. @param {string} stdout @returns {string|null} */
function envelopeConversation(stdout) {
  try { const id = JSON.parse(stdout)?.conversation_id; return typeof id === 'string' && id ? id : null; } catch { return null; }
}

/**
 * The agy print driver: one `agy -p` process per turn, with standard input closed. A turn may resume the first turn's
 * conversation (`--conversation ID`), and must then run in it. Each turn appends the timeline's turn line before its
 * process starts, leaves result-N.json (agy's JSON envelope) and stderr-N.log in root, and waits `settleMs` after its
 * process exits (a probe that watches containment past the exit). Returns each turn's conversation id and its window (ms),
 * from just before its process starts to its exit.
 * @param {{executable: string, args: string[], env: Record<string, string>, cwd: string, root: string, timeline: string,
 *   owner: Pick<ReturnType<typeof import('../live.mjs').ownedProcesses>, 'run'>, log: (message: string) => void,
 *   turns: {prompt: string, resume?: boolean, settleMs?: number}[]}} options
 * @returns {Promise<{id: string, from: number, to: number}[]>}
 */
export async function agyPrintTurns({ executable, args, env, cwd, root, timeline, owner, log, turns }) {
  if (!turns.length || turns[0].resume) throw new Error('the first print turn starts the conversation');
  /** @type {{id: string, from: number, to: number}[]} */
  const ran = [];
  for (const [offset, { prompt, resume = false, settleMs = 0 }] of turns.entries()) {
    const number = offset + 1, first = ran[0]?.id, from = Date.now();
    driverLine({ timeline }, { kind: 'turn', turn: number });
    const result = await owner.run(executable, [...args, '-p', prompt, '--output-format', 'json', ...(resume ? ['--conversation', first] : [])], { cwd, env });
    const to = Date.now();
    writeFileSync(join(root, `result-${number}.json`), result.stdout, { mode: 0o600 });
    writeFileSync(join(root, `stderr-${number}.log`), result.stderr, { mode: 0o600 });
    log(`print turn ${number} rc=${result.code ?? result.signal}`);
    if (result.code !== 0) throw new Error(`print turn ${number} failed; see stderr-${number}.log`);
    const id = envelopeConversation(result.stdout);
    if (id === null) throw new Error(`print turn ${number} returned no conversation_id; see result-${number}.json`);
    if (resume && id !== first) throw new Error(`print turn ${number} resumed conversation ${first} but ran in ${id}`);
    ran.push({ id, from, to });
    await delay(settleMs);
  }
  return ran;
}

/** Accepts agy's run_command approval prompt once. @param {any} ctx */
async function approve(ctx) {
  await ctx.terminal.waitFor('run_command approval prompt', async () => TUI.approval.test(await ctx.terminal.pane()), 60000);
  await ctx.terminal.snapshot('approval');
  await ctx.terminal.keys('Enter');
}

/** @param {any} ctx */
async function ready(ctx) {
  await ctx.terminal.waitFor('agy pane drawn', async () => /\S/.test(await ctx.terminal.pane()), 60000);
  await delay(TUI.settleMs); await ctx.terminal.snapshot('start');
}
/** @param {any} ctx */
async function exit(ctx) { await ctx.terminal.submit(TUI.quit); }
/** A stand-in program that answers main requests with `main` and auxiliary ones with a title. @param {string} main */
const answer = (main) => () => (/** @type {{main: boolean}} */ request) => ({ text: request.main ? main : 'probe title' });

/**
 * A probe with a print program: the same subscribers, model and expectations, its turns driven by agyPrintTurns.
 * @param {any} definition @param {(ctx: any) => {prompt: string, resume?: boolean, settleMs?: number}[]} turns
 */
const withPrint = (definition, turns) => ({ ...definition, print: { args: [], turns, expect: definition.expect } });

/** How long an outer probe watches after its turn, past the containment bound its verdict applies. @param {string} mode */
const outerWatchMs = (mode) => mode === 'timeout' ? 6000 : 3000;

/**
 * outer-timeout and outer-kill: a subscriber hanging past its timeoutMs on SessionStart and Stop, with the relay
 * entries' handler timeout lowered to 3 s (timeout) or the watcher sending SIGTERM to each relay hook process once it
 * is 1 s old (kill). Neither wraps relay in the capture shim, so agy's timeout and the watcher's signal reach relay
 * itself. agy guards no tool call here, so the verdict reads what agy did from the timeline (no `file`).
 * @param {string} mode @returns {any}
 */
const outer = (mode) => withPrint({
  harnessTimeoutSeconds: mode === 'timeout' ? 3 : undefined,
  killAfterMs: mode === 'kill' ? 1000 : undefined,
  subscribers: () => [
    { name: 'hang-notice', role: 'notice', kinds: ['session-start'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-guard-stop', role: 'guard', kinds: ['turn-end'], mode: ['hang', '30'], timeoutMs: 15000 },
  ],
  script: answer('outer turn done'),
  expect: () => ({ outer: { mode, maxLifetimeMs: mode === 'timeout' ? 5000 : 3000, events: ['SessionStart', 'Stop'] } }),
  async flow(/** @type {any} */ ctx) {
    await ready(ctx);
    await ctx.terminal.submit(`probe outer ${ctx.marker}: reply`);
    await ctx.terminal.waitFor('Stop dispatched', ctx.seen(/-hang-turn-end-Stop\.json$/), 120000);
    await delay(outerWatchMs(mode)); await ctx.terminal.snapshot('turn');
    await exit(ctx);
  },
}, (ctx) => [{ prompt: `probe outer ${ctx.marker}: reply`, settleMs: outerWatchMs(mode) }]);

/** The stop-fail-open phases, in order, each naming the cause its Stop should show. */
const FAIL_OPEN = Object.freeze([{ name: 'missing', cause: 'missing' }, { name: 'timeout', cause: 'timeout' }, { name: 'denial', cause: 'denial' }]);
/** The exact reason stop-fail-open's explicit denial gives. @param {any} ctx */
const exactReason = (ctx) => `PROBE-CONTINUE ${ctx.marker}: answer once more, then stop`;
/** @param {Record<string, unknown>} fields */
const stopGuard = (fields) => ({ name: 'stop-guard', role: 'guard', kinds: ['turn-end'], ...fields });
/** A stand-in program: the first main request calls run_command with `args`, any later one answers `text`. @param {Record<string, unknown>} args @param {string} text */
const commandOnce = (args, text) => {
  let main = 0;
  return (/** @type {{main: boolean}} */ request) => !request.main ? { text: 'probe title' } : ++main === 1 ? { functionCall: { name: 'run_command', args } } : { text };
};
/** Whether a request body already carries a tool's result. @param {any} body */
const hasToolResult = (body) => (body?.contents ?? []).some((/** @type {any} */ content) => (content?.parts ?? []).some((/** @type {any} */ part) => part?.functionResponse));

/** @type {Record<string, any>} */
export const PROBES = {
  // The notice must reach the first main request intact; the allowing guard gives the block its Stop guard row.
  delivery: withPrint({
    capture: true,
    subscribers: (/** @type {any} */ ctx) => [
      { name: 'ss-notice', role: 'notice', kinds: ['session-start'], mode: ['notice', '10000', `SS${ctx.marker}`] },
      { name: 'stop-guard', role: 'guard', kinds: ['turn-end'], mode: ['guard', 'zzz-never'] },
      { name: 'obs', role: 'observer', kinds: Object.values(KINDS), mode: ['observe'] },
    ],
    script: answer('probe turn done'),
    expect: (/** @type {any} */ ctx) => ({ contexts: [{ label: 'SessionStart', marker: `SS${ctx.marker}`, size: 10000, first: true }],
      observed: Object.values(KINDS), stopAllowed: true, registry: { harness: 'agy' } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe delivery ${ctx.marker}: reply`);
      await ctx.terminal.waitFor('Stop reply captured', captured(ctx, 'Stop'), 120000);
      await delay(2000); await ctx.terminal.snapshot('turn');
      await exit(ctx);
    },
  }, (ctx) => [{ prompt: `probe delivery ${ctx.marker}: reply` }]),
  // Two turns, each denied at executionNum 0 with a fresh marker and allowed on the re-fire; a native recorder beside relay.
  'stop-retry': withPrint({
    capture: true,
    subscribers: (/** @type {any} */ ctx) => [stopGuard({ mode: ['stopguard', 'first', ctx.timeline] })],
    natives: (/** @type {any} */ ctx) => ({ Stop: [{ command: nativeStop(ctx) }] }),
    script: answer('retry turn done'),
    expect: () => ({ stopRetry: { turns: 2 } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      for (const turn of [1, 2]) if (!(await driveTurn(ctx, turn, `probe stop retry ${turn} ${ctx.marker}: reply`))) break;
      await exit(ctx);
    },
  }, (ctx) => [1, 2].map((turn) => ({ prompt: `probe stop retry ${turn} ${ctx.marker}: reply`, resume: turn > 1 }))),
  // The guard missing, then hanging past its timeoutMs, then denying once with an exact reason: one turn per phase.
  'stop-fail-open': {
    capture: true,
    phases: (/** @type {any} */ ctx) => FAIL_OPEN.map(({ name, cause }) => ({ name, cause, subscribers: [
      name === 'missing' ? stopGuard({ mode: [], command: 'relay-probe-missing' })
        : name === 'timeout' ? stopGuard({ mode: ['hang', '30'], timeoutMs: 5000 })
          : stopGuard({ mode: ['stopguard', 'exact', ctx.timeline, exactReason(ctx)] })] })),
    script: answer('fail-open turn done'),
    expect: (/** @type {any} */ ctx) => ({ failOpen: { phases: FAIL_OPEN.map((phase) => phase.cause === 'denial' ? { ...phase, reason: exactReason(ctx) } : phase), limitMs: TURN.limitMs } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      for (const [index, { name }] of FAIL_OPEN.entries()) {
        if (index > 0) ctx.phase(name);
        if (!(await driveTurn(ctx, index + 1, `probe fail-open ${name} ${ctx.marker}: reply`))) break;
      }
      await exit(ctx);
    },
  },
  // A 10 s background run_command ends the turn busy; the guard denies only the wake Stop that follows.
  'stop-wake': {
    capture: true,
    subscribers: (/** @type {any} */ ctx) => [stopGuard({ mode: ['stopguard', 'wake', ctx.timeline] })],
    script: (/** @type {any} */ ctx) => commandOnce({ CommandLine: `sleep 10; touch wake-${ctx.marker}.txt`, WaitMsBeforeAsync: 500, toolSummary: 'probe wake' }, 'wake turn done'),
    expect: () => ({ wake: true }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await driveTurn(ctx, 1, `probe wake ${ctx.marker}: run the command in the background, then reply`, { during: () => approve(ctx),
        until: (lines) => lines.some((line) => line.source === 'guard' && line.fullyIdle === true) });
      await exit(ctx);
    },
  },
  // Escape while the main response is held, then Escape while run_command runs; each phase watches 15 s for Stop.
  cancel: {
    capture: true,
    subscribers: () => [{ name: 'obs', role: 'observer', kinds: Object.values(KINDS), mode: ['observe'] }],
    script: (/** @type {any} */ ctx) => (/** @type {{main: boolean, body: any}} */ request) => {
      if (!request.main) return { text: 'probe title' };
      const phase = [...requestText(request.body).matchAll(/probe cancel (held|tool)/g)].at(-1)?.[1];
      if (phase === 'held') return { hold: true };
      if (phase === 'tool' && !hasToolResult(request.body)) return { functionCall: { name: 'run_command', args: { CommandLine: `touch cancel-${ctx.marker}.started; sleep 30`, WaitMsBeforeAsync: 60000, toolSummary: 'probe cancel' } } };
      return { text: 'cancel turn done' };
    },
    expect: () => ({ cancel: { labels: ['held', 'tool'], windowMs: CANCEL_WINDOW_MS } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      for (const [index, label] of ['held', 'tool'].entries()) {
        const from = timelineLines(ctx.timeline).length;
        driverLine(ctx, { kind: 'turn', turn: index + 1 });
        await ctx.terminal.submit(`probe cancel ${label} ${ctx.marker}: reply`);
        if (label === 'held') await ctx.terminal.waitFor('main request held', () => timelineLines(ctx.timeline).slice(from).some((line) => line.source === 'model' && line.main), 60000);
        else {
          await approve(ctx);
          await ctx.terminal.waitFor('run_command running', () => existsSync(join(ctx.dirs.work, `cancel-${ctx.marker}.started`)), 60000);
        }
        driverLine(ctx, { kind: 'cancel', label });
        await ctx.terminal.keys('Escape');
        await delay(CANCEL_WINDOW_MS + 1000); await ctx.terminal.snapshot(`cancel-${label}`);
      }
      await exit(ctx);
    },
  },
  'outer-timeout': outer('timeout'),
  'outer-kill': outer('kill'),
  schedule: {
    relay: false,
    subscribers: () => [],
    natives: (/** @type {any} */ ctx) => Object.fromEntries(Object.keys(KINDS).map((event) => [event, ['a', 'b'].map((label) => ({ command: sleeper(ctx, label, 2) }))])),
    script: answer('schedule turn done'),
    // Each event's kind is its own evidence: a mixed schedule (serial SessionStart, parallel Stop) is a valid result.
    expect: () => ({ schedule: { events: Object.keys(KINDS), labels: ['a', 'b'], holdMs: 2000, perEvent: true } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe schedule ${ctx.marker}: reply`);
      await ctx.terminal.waitFor('both events slept', slept(ctx, 4), 120000);
      await exit(ctx);
    },
  },
  // One turn with one run_command call: a native inject recorder on PreInvocation returns a fresh marker per model
  // call, writing its timeline line before its reply; relay's entries run unwrapped beside it with an observer.
  preinvocation: {
    subscribers: () => [{ name: 'obs', role: 'observer', kinds: Object.values(KINDS), mode: ['observe'] }],
    natives: (/** @type {any} */ ctx) => ({ PreInvocation: [{ command: injector(ctx) }] }),
    script: (/** @type {any} */ ctx) => commandOnce({ CommandLine: `touch preinvocation-${ctx.marker}.txt`, WaitMsBeforeAsync: 60000, toolSummary: 'probe preinvocation' }, 'preinvocation turn done'),
    expect: () => ({ preinvocation: { event: 'PreInvocation' } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      driverLine(ctx, { kind: 'turn', turn: 1 });
      await ctx.terminal.submit(`probe preinvocation ${ctx.marker}: call the tool once, then reply`);
      await approve(ctx);
      await ctx.terminal.waitFor('Stop observed', ctx.seen(/-observe-turn-end-Stop\.json$/), 120000);
      await delay(2000); await ctx.terminal.snapshot('turn');
      await exit(ctx);
    },
  },
};

/**
 * Starts the stand-in, writes the scratch home and records the binary's identity, its version read by live.mjs
 * versionIn, the parser the contract run's pin uses, so the two agree. `harnessExec` gives the argv
 * that runs the binary (the binary itself; tests run a fake agy through it). `hostEnv` is read only to find the
 * binary. The session's `record` goes into probe.json.
 * @param {any} ctx
 */
export async function prepare(ctx) {
  const { root, dirs, harnessBin, hostEnv, harnessExec = (/** @type {string} */ binary) => [binary], settings, owner, definition, timeline } = ctx;
  const binary = resolveBinary({ harnessBin, env: hostEnv });
  const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
  const stub = await startGeminiStub({ dir: dirs.requests, timeline, script: definition.script(ctx) });
  owner.onAbort(() => { void stub.stop().catch(() => {}); });
  try {
    const home = join(root, 'home');
    for (const dir of ['.gemini/antigravity-cli/cache', '.gemini/config']) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
    for (const [file, value] of Object.entries(scratchHome(realpathSync(dirs.work)))) writeFileSync(join(home, '.gemini/antigravity-cli', file), `${JSON.stringify(value)}\n`, { mode: 0o600 });
    writeFileSync(join(home, '.gemini/config/hooks.json'), settings, { mode: 0o600 });
    const env = agyEnvironment({ home, stateDir: dirs.state, baseUrl: stub.url });
    const [executable, ...leading] = harnessExec(binary);
    const reported = await owner.run(executable, [...leading, '--version'], { cwd: dirs.work, env, timeout: 10000 });
    if (reported.code !== 0) throw new Error(`agy --version failed: ${reported.stderr}`);
    const version = versionIn(reported.stdout);
    if (!version) throw new Error(`agy --version printed no version: ${reported.stdout.trim()}`);
    const command = ['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable, ...leading].map(shellQuote).join(' ');
    // printArgs: what comes before a print turn's own arguments (nothing for the binary itself).
    return { version, command, executable, printArgs: leading, env, stop: () => stub.stop(),
      record: { binary: { path: binary, sha256, version }, model: { variable: BASE_URL_VARIABLE, url: stub.url } } };
  } catch (error) {
    await stub.stop().catch(() => {});
    throw error;
  }
}
