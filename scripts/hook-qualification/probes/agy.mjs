// @ts-check
// agy live probes for cli.mjs: the real agy binary (never hq's launcher), interactive in a private tmux server,
// against the in-process Gemini stand-in (gemini-stub.mjs) that `prepare` starts and the session's `stop` ends.
// The scratch home holds only ~/.gemini/antigravity-cli/settings.json and the probe's hooks file at
// ~/.gemini/config/hooks.json, and the environment is built key by key (agyEnvironment). Probes whose verdict
// reads relay's reply set `capture: true`, so their relay entries run behind agy-capture.mjs; the others run
// planHooks's command directly, so an outer timeout or kill reaches relay itself.
//
// Provisional until the first pilot on 1.6.1 (Task 7): the base-URL variable (hq-d1dd06's session named
// GOOGLE_GEMINI_BASE_URL), the main model's name, and the TUI matchers below. A wrong guess fails closed:
// agy reaching no stand-in, or every request counted auxiliary, fails the delivery verdict.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { delay, shellQuote } from '../live.mjs';
import { agyHooksFile } from '../agy-hooks.mjs';
import { startGeminiStub } from './gemini-stub.mjs';

/** The hook kind each agy binding dispatches. */
export const KINDS = Object.freeze({ SessionStart: 'session-start', Stop: 'turn-end' });
/** The variable agy's Gemini provider reads its base URL from. */
export const BASE_URL_VARIABLE = 'GOOGLE_GEMINI_BASE_URL';
/** The model agy's main turns request; any other model's request is auxiliary (the title call). */
export const MAIN_MODEL = 'gemini-3.8-flash-low';
const DUMMY_KEY = 'relay-probe-dummy-gemini-key';
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
/** Readiness is any drawn pane after a settle delay; `/quit` ends the session. */
const TUI = Object.freeze({ settleMs: 2000, quit: '/quit' });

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

/** The probe's hooks file text, in agy's one-group shape. @param {Parameters<typeof agyHooksFile>[0]} options */
export function hooksFile(options) { return agyHooksFile(options); }

const sleeper = (/** @type {any} */ ctx, /** @type {string} */ label, /** @type {number} */ seconds) => [ctx.node, ctx.sub, ctx.dirs.native, 'sleep', label, String(seconds)].map(shellQuote).join(' ');
/** A predicate: the capture shim has recorded a reply for this event. @param {any} ctx @param {string} event */
const captured = (ctx, event) => () => existsSync(join(ctx.root, 'capture')) && readdirSync(join(ctx.root, 'capture')).some((file) => file.endsWith(`-${event}.json`));
/** A predicate: the native sleepers have logged this many entries. @param {any} ctx @param {number} count */
const slept = (ctx, count) => () => existsSync(join(ctx.dirs.native, 'schedule.jsonl'))
  && readFileSync(join(ctx.dirs.native, 'schedule.jsonl'), 'utf8').split('\n').filter(Boolean).length >= count;

/** @param {any} ctx */
async function ready(ctx) {
  await ctx.terminal.waitFor('agy pane drawn', async () => /\S/.test(await ctx.terminal.pane()), 60000);
  await delay(TUI.settleMs); await ctx.terminal.snapshot('start');
}
/** @param {any} ctx */
async function exit(ctx) { await ctx.terminal.submit(TUI.quit); }
/** A stand-in program that answers main requests with `main` and auxiliary ones with a title. @param {string} main */
const answer = (main) => () => (/** @type {{main: boolean}} */ request) => ({ text: request.main ? main : 'probe title' });

/** @param {string} mode @returns {any} */
const outer = (mode) => ({
  harnessTimeoutSeconds: mode === 'timeout' ? 3 : undefined,
  killAfterMs: mode === 'kill' ? 1000 : undefined,
  subscribers: () => [
    { name: 'hang-notice', role: 'notice', kinds: ['session-start'], mode: ['hang', '30'], timeoutMs: 15000 },
    { name: 'hang-guard-stop', role: 'guard', kinds: ['turn-end'], mode: ['hang', '30'], timeoutMs: 15000 },
  ],
  script: answer('outer turn done'),
  expect: (/** @type {any} */ ctx) => ({ outer: { mode, file: `outer-${ctx.marker}.txt`, maxLifetimeMs: mode === 'timeout' ? 5000 : 3000, events: ['SessionStart', 'Stop'] } }),
  async flow(/** @type {any} */ ctx) {
    await ready(ctx);
    await ctx.terminal.submit(`probe outer ${ctx.marker}: reply`);
    await ctx.terminal.waitFor('Stop dispatched', ctx.seen(/-hang-turn-end-Stop\.json$/), 120000);
    await delay(mode === 'timeout' ? 6000 : 3000); await ctx.terminal.snapshot('turn');
    await exit(ctx);
  },
});

/** @type {Record<string, any>} */
export const PROBES = {
  // The notice must reach the first main request intact; the allowing guard gives the block its Stop guard row.
  delivery: {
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
  },
  'outer-timeout': outer('timeout'),
  'outer-kill': outer('kill'),
  schedule: {
    relay: false,
    subscribers: () => [],
    natives: (/** @type {any} */ ctx) => Object.fromEntries(Object.keys(KINDS).map((event) => [event, ['a', 'b'].map((label) => ({ command: sleeper(ctx, label, 2) }))])),
    script: answer('schedule turn done'),
    expect: () => ({ schedule: { events: Object.keys(KINDS), labels: ['a', 'b'], holdMs: 2000 } }),
    async flow(/** @type {any} */ ctx) {
      await ready(ctx);
      await ctx.terminal.submit(`probe schedule ${ctx.marker}: reply`);
      await ctx.terminal.waitFor('both events slept', slept(ctx, 4), 120000);
      await exit(ctx);
    },
  },
};

/**
 * Starts the stand-in, writes the scratch home and records the binary's identity. `harnessExec` gives the argv
 * that runs the binary (the binary itself; tests run a fake agy through it). `hostEnv` is read only to find the
 * binary. The session's `record` goes into probe.json.
 * @param {any} ctx
 */
export async function prepare(ctx) {
  const { root, dirs, harnessBin, hostEnv, harnessExec = (/** @type {string} */ binary) => [binary], settings, owner, definition, timeline } = ctx;
  const binary = resolveBinary({ harnessBin, env: hostEnv });
  const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
  const stub = await startGeminiStub({ dir: dirs.requests, mainModel: MAIN_MODEL, timeline, script: definition.script(ctx) });
  owner.onAbort(() => { void stub.stop().catch(() => {}); });
  try {
    const home = join(root, 'home');
    for (const dir of ['.gemini/antigravity-cli', '.gemini/config']) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.gemini/antigravity-cli/settings.json'), `${JSON.stringify({ modelProvider: 'gemini' })}\n`, { mode: 0o600 });
    writeFileSync(join(home, '.gemini/config/hooks.json'), settings, { mode: 0o600 });
    const env = agyEnvironment({ home, stateDir: dirs.state, baseUrl: stub.url });
    const [executable, ...leading] = harnessExec(binary);
    const reported = await owner.run(executable, [...leading, '--version'], { cwd: dirs.work, env, timeout: 10000 });
    if (reported.code !== 0) throw new Error(`agy --version failed: ${reported.stderr}`);
    const version = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(reported.stdout)?.[0];
    if (!version) throw new Error(`agy --version printed no version: ${reported.stdout.trim()}`);
    const command = ['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable, ...leading].map(shellQuote).join(' ');
    return { version, command, executable: binary, env, stop: () => stub.stop(),
      record: { binary: { path: binary, sha256, version }, model: { variable: BASE_URL_VARIABLE, url: stub.url, mainModel: MAIN_MODEL } } };
  } catch (error) {
    await stub.stop().catch(() => {});
    throw error;
  }
}
