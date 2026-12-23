// @ts-check
// Shared live-harness driver for qualification probes. Real harnesses use private homes, a loopback
// stub model, bounded waits and owned cleanup; this module never reads or changes live host hooks.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STUB = join(fileURLToPath(new URL('.', import.meta.url)), 'stub-model.mjs');
export const delay = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));
export const shellQuote = (/** @type {unknown} */ value) => `'${String(value).replaceAll("'", "'\\''")}'`;
/**
 * The version a harness's `--version` output names: its first dotted number (`2.1.336 (Claude Code)`, `codex-cli
 * 0.177.3`, `agy 1.6.1-rc.1` gives 1.6.1), or undefined. The one parser for the contract run's pin and every
 * identity a probe records, which must agree.
 * @param {string} text @returns {string|undefined}
 */
export const versionIn = (text) => /(\d+(?:\.\d+)+)/.exec(text)?.[1];
function requireThat(/** @type {unknown} */ ok, /** @type {string} */ message) { if (!ok) throw new Error(message); }

/** @param {{home: string, port: number, path?: string, terminal?: boolean}} options */
export function liveEnvironment({ home, port, path = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), terminal = false }) {
  return {
    PATH: path, HOME: home, ...(terminal ? { TERM: 'xterm-256color' } : {}), LANG: 'C.UTF-8',
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_STATE_HOME: join(home, '.local/state'), XDG_CONFIG_HOME: join(home, '.config'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-ant-stub-0000000000000000',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
  };
}

/** @param {{runDir: string, replies: unknown[], stubModule?: string, readyTimeoutMs?: number}} options */
export async function startStubModel({ runDir, replies, stubModule = STUB, readyTimeoutMs = 5000 }) {
  const root = resolve(runDir), requests = join(root, 'requests');
  mkdirSync(requests, { recursive: true, mode: 0o700 });
  const script = join(root, 'script.json');
  writeFileSync(script, `${JSON.stringify(replies, null, 2)}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [stubModule, '0', requests, script], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { PATH: '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8' },
  });
  const { pid } = child;
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
  /** @type {(value?: unknown) => void} */
  let stopResolved = () => {};
  const stopped = new Promise((done) => { stopResolved = done; });
  /** @type {Promise<number>} */
  const ready = new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`stub did not listen: ${stderr || stdout}`)), readyTimeoutMs);
    child.stdout.on('data', () => {
      const match = /listening (\d+)/.exec(stdout);
      if (match) { clearTimeout(timer); resolveReady(Number(match[1])); }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(timer); reject(new Error(`stub exited ${code ?? signal}: ${stderr}`)); });
  });
  const stop = async () => {
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) { stopResolved(); return stopped; }
    child.kill('SIGTERM');
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let killTimer;
    try {
      await Promise.race([exited, new Promise((done) => { killTimer = setTimeout(done, 3000); })]);
    } finally {
      clearTimeout(killTimer);
    }
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    stopResolved();
    return stopped;
  };
  try {
    return { port: await ready, pid, stop };
  } catch (error) {
    /** @type {Error & { pid?: number }} */
    const failure = error instanceof Error ? error : new Error(String(error));
    if (pid !== undefined) failure.pid = pid;
    await stop();
    throw failure;
  }
}

/**
 * Processes a live probe starts, killed on SIGINT/SIGTERM or close, with one abort reason shared by
 * every bounded wait. Callers register extra cleanups (a tmux server, a stub) with onAbort.
 * @param {{timeoutMs?: number}} [options]
 */
export function ownedProcesses({ timeoutMs = 120000 } = {}) {
  /** @type {Set<import('node:child_process').ChildProcess>} */
  const active = new Set();
  /** @type {Set<() => void>} */
  const cleanups = new Set();
  /** @type {Error|null} */
  let aborted = null;
  const abort = (/** @type {string} */ signal) => {
    aborted ??= new Error(`live probe interrupted by ${signal}`);
    for (const child of active) child.kill('SIGKILL');
    for (const cleanup of cleanups) cleanup();
  };
  const onInt = () => abort('SIGINT'), onTerm = () => abort('SIGTERM');
  process.once('SIGINT', onInt); process.once('SIGTERM', onTerm);
  const check = () => { if (aborted) throw aborted; };
  /**
   * @param {string} command @param {string[]} args
   * @param {{cwd?: string, env?: Record<string, string>, timeout?: number, input?: string}} [options]
   * @returns {Promise<{code: number|null, signal: string|null, stdout: string, stderr: string}>}
   */
  async function run(command, args, { cwd, env, timeout = timeoutMs, input } = {}) {
    check();
    const child = spawn(command, args, { cwd, env, timeout, killSignal: 'SIGKILL', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    active.add(child);
    let stdout = '', stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk; if (Buffer.byteLength(stdout) > 16 * 1024 * 1024) child.kill('SIGKILL'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk; if (Buffer.byteLength(stderr) > 16 * 1024 * 1024) child.kill('SIGKILL'); });
    if (input !== undefined) child.stdin?.end(input);
    /** @type {{code: number|null, signal: string|null, stdout: string, stderr: string}} */
    const result = await new Promise((resolveResult, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolveResult({ code, signal, stdout, stderr }));
    });
    active.delete(child);
    check();
    requireThat(Buffer.byteLength(stdout) <= 16 * 1024 * 1024 && Buffer.byteLength(stderr) <= 16 * 1024 * 1024, `${command} output exceeded 16 MiB`);
    return result;
  }
  return {
    run, check,
    get aborted() { return aborted; },
    onAbort(/** @type {() => void} */ cleanup) { cleanups.add(cleanup); return () => cleanups.delete(cleanup); },
    close() {
      process.removeListener('SIGINT', onInt); process.removeListener('SIGTERM', onTerm);
      for (const child of active) child.kill('SIGKILL');
    },
  };
}

/**
 * A private tmux server (its socket in a fresh 0700 directory) holding one session, so a real
 * interactive harness runs without the live desktop. Every wait is bounded and leaves a pane
 * snapshot on timeout.
 * @param {{root: string, label: string, owner: ReturnType<typeof ownedProcesses>, log: (message: string) => void}} options
 */
export function privateTmux({ root, label, owner, log }) {
  const socketDir = mkdtempSync(join(tmpdir(), 'rqs-')), socket = join(socketDir, 'tmux.sock');
  const session = label.replace(/[^A-Za-z0-9_-]/g, '-');
  const tmuxEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8' };
  const tmux = (/** @type {string[]} */ args, timeout = 10000) => owner.run('tmux', ['-S', socket, ...args], { cwd: root, env: tmuxEnv, timeout });
  let closed = false;
  const kill = () => { if (!closed) spawnSync('tmux', ['-S', socket, 'kill-server'], { env: tmuxEnv }); };
  const release = owner.onAbort(kill);
  const pane = async () => (await tmux(['capture-pane', '-p', '-t', session])).stdout;
  const snapshot = async (/** @type {string} */ name) => { writeFileSync(join(root, `pane-${name}.txt`), await pane(), { mode: 0o600 }); };
  return {
    pane, snapshot,
    /** @param {string} command a shell command line (quote it with shellQuote) @param {string} cwd */
    async start(command, cwd) {
      const started = await tmux(['new-session', '-d', '-s', session, '-x', '200', '-y', '50', '-c', cwd, command]);
      requireThat(started.code === 0, `tmux new-session failed: ${started.stderr}`);
    },
    /** @param {string} description @param {() => Promise<unknown>|unknown} predicate */
    async waitFor(description, predicate, limit = 60000) {
      const deadline = Date.now() + limit;
      while (!owner.aborted && Date.now() < deadline) {
        if (await predicate()) { log(`ok: ${description}`); return; }
        await delay(250);
      }
      await snapshot(`timeout-${Date.now()}`).catch(() => {});
      log(`TIMEOUT waiting for ${description}`);
      throw owner.aborted ?? new Error(`timed out waiting for ${description}`);
    },
    /** @param {string} text */
    async submit(text) {
      await tmux(['send-keys', '-t', session, '-l', text]); await delay(400); await tmux(['send-keys', '-t', session, 'Enter']);
      log(`submitted: ${text}`);
    },
    /** @param {...string} keys */
    async keys(...keys) { await tmux(['send-keys', '-t', session, ...keys]); log(`keys: ${keys.join(' ')}`); },
    async alive() { return (await tmux(['has-session', '-t', session])).code === 0; },
    close() { kill(); closed = true; release(); rmSync(socketDir, { recursive: true, force: true }); },
  };
}

/** @param {string|undefined} value @param {string} name */
export function harnessPath(value, name = 'claude') {
  if (value) return realpathSync(value);
  const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent' } });
  requireThat(found.status === 0 && found.stdout.trim(), `${name} is not on PATH; pass --${name} PATH`);
  return realpathSync(found.stdout.trim());
}

/** The onboarding and trust state a private Claude Code home needs to start without a dialog. @param {string} home @param {string} work */
export function seedClaudeHome(home, work) {
  mkdirSync(join(home, '.claude'), { recursive: true, mode: 0o700 });
  const configuration = { hasCompletedOnboarding: true, theme: 'dark', numStartups: 5,
    customApiKeyResponses: { approved: ['tub-0000000000000000'], rejected: [] },
    projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } };
  writeFileSync(join(home, '.claude/.claude.json'), JSON.stringify(configuration), { mode: 0o600 });
  writeFileSync(join(home, '.claude.json'), JSON.stringify(configuration), { mode: 0o600 });
}

/**
 * The config.toml of a private Codex home: the scripted local provider, a trusted work directory and a quiet terminal.
 * @param {string} work @param {string} baseUrl
 */
export function codexConfigToml(work, baseUrl) {
  return [
    'model = "mock-model"', 'model_provider = "relay_scripted"', 'approval_policy = "on-request"', 'sandbox_mode = "workspace-write"',
    'cli_auth_credentials_store = "file"',
    `[projects.${JSON.stringify(work)}]`, 'trust_level = "trusted"',
    '[model_providers.relay_scripted]', 'name = "relay scripted"', `base_url = ${JSON.stringify(baseUrl)}`, 'wire_api = "responses"',
    'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false', 'requires_openai_auth = false',
    '[tui]', 'screen_reader_detection_done = true', 'show_tooltips = false', '',
  ].join('\n');
}

/**
 * A predicate over the raw hook payloads a selection recorder wrote (`payloads/<event>-<index>-...json`):
 * true once one of the event's payloads carries every given top-level field value.
 * @param {string} root @param {string} event @param {Record<string, unknown>} fields
 */
export function payloadSeen(root, event, fields) {
  return () => {
    let files;
    try { files = readdirSync(join(root, 'payloads')); } catch { return false; }
    return files.filter((file) => file.startsWith(`${event}-`) && file.endsWith('.json')).some((file) => {
      let value;
      try { value = JSON.parse(readFileSync(join(root, 'payloads', file), 'utf8')); } catch { return false; }
      return Object.entries(fields).every(([key, expected]) => value?.[key] === expected);
    });
  };
}

/**
 * @typedef {{prompt: string, resume?: boolean, allowFailure?: boolean}} PrintTurn
 * @typedef {{print?: PrintTurn[], interactive?: (ctx: any) => Promise<void>}} SessionProgram
 */

/**
 * The print driver: `-p` turns of one Claude Code session. A turn may resume the first turn's session, and
 * one expected to fail may say so (its session id is then null). Each turn leaves result-N.json,
 * stderr-N.log and its hooks debug log debug-N.log in root.
 * @param {{executable: string, args: string[], env: Record<string, string>, cwd: string, root: string,
 *   owner: ReturnType<typeof ownedProcesses>, log: (message: string) => void, turns: PrintTurn[]}} options
 * @returns {Promise<(string|null)[]>}
 */
export async function printTurns({ executable, args, env, cwd, root, owner, log, turns }) {
  requireThat(turns.length > 0 && !turns[0].resume, 'the first print turn starts the session');
  /** @type {string|null} */
  let session = null;
  const ids = [];
  for (const [offset, turn] of turns.entries()) {
    const number = offset + 1, resume = turn.resume ? session : null;
    const argv = ['-p', ...args, ...(resume ? ['--resume', resume] : []), '--output-format', 'json',
      '--debug', 'hooks', '--debug-file', join(root, `debug-${number}.log`), turn.prompt];
    const result = await owner.run(executable, argv, { cwd, env });
    writeFileSync(join(root, `result-${number}.json`), result.stdout, { mode: 0o600 });
    writeFileSync(join(root, `stderr-${number}.log`), result.stderr, { mode: 0o600 });
    log(`print turn ${number} rc=${result.code ?? result.signal}`);
    if (turn.allowFailure === true && result.code !== 0) { ids.push(null); continue; }
    requireThat(result.code === 0, `print turn ${number} failed; see stderr-${number}.log`);
    const output = JSON.parse(result.stdout);
    requireThat(typeof output.session_id === 'string', `print turn ${number} returned no session id`);
    session ??= output.session_id;
    ids.push(output.session_id);
  }
  return ids;
}

/** What every `codex exec` turn passes: JSONL events, the probe's scratch hooks run untrusted for this invocation only. */
export const CODEX_EXEC_FLAGS = Object.freeze(['--json', '--dangerously-bypass-hook-trust', '--skip-git-repo-check']);

/**
 * The Codex print driver: `codex exec` turns of one thread. A turn may resume the first turn's thread
 * (`codex exec resume THREAD`), and one expected to fail may say so (its thread id is then null). The
 * thread id is the first turn's `thread.started` event. Each turn leaves result-N.jsonl and stderr-N.log
 * in root. Standard input is closed, so exec reads no prompt from it.
 * @param {{executable: string, args: string[], env: Record<string, string>, cwd: string, root: string,
 *   owner: ReturnType<typeof ownedProcesses>, log: (message: string) => void, turns: PrintTurn[]}} options
 * @returns {Promise<(string|null)[]>}
 */
export async function codexExecTurns({ executable, args, env, cwd, root, owner, log, turns }) {
  requireThat(turns.length > 0 && !turns[0].resume, 'the first print turn starts the thread');
  /** @type {string|null} */
  let thread = null;
  const ids = [];
  for (const [offset, turn] of turns.entries()) {
    const number = offset + 1;
    requireThat(!turn.resume || thread !== null, `print turn ${number} resumes a thread the first turn never reported`);
    const argv = ['exec', ...(turn.resume ? ['resume'] : []), ...CODEX_EXEC_FLAGS, ...args, ...(turn.resume ? [/** @type {string} */ (thread)] : []), turn.prompt];
    const result = await owner.run(executable, argv, { cwd, env });
    writeFileSync(join(root, `result-${number}.jsonl`), result.stdout, { mode: 0o600 });
    writeFileSync(join(root, `stderr-${number}.log`), result.stderr, { mode: 0o600 });
    log(`print turn ${number} rc=${result.code ?? result.signal}`);
    if (turn.allowFailure === true && result.code !== 0) { ids.push(null); continue; }
    requireThat(result.code === 0, `print turn ${number} failed; see stderr-${number}.log`);
    const started = result.stdout.split('\n').flatMap((line) => {
      try { const event = JSON.parse(line); return event?.type === 'thread.started' && typeof event.thread_id === 'string' ? [event.thread_id] : []; } catch { return []; }
    });
    requireThat(started.length === 1, `print turn ${number} reported ${started.length} thread.started events`);
    thread ??= started[0];
    ids.push(started[0]);
  }
  return ids;
}

/**
 * Run one startup session and one resumed session against a private Claude Code home. A caller program
 * replaces those default turns: `print` is a list of `-p` turns (each may resume the first turn's session,
 * and one expected to fail may say so), and `interactive` drives one startup session through its context
 * (waitFor, has, payload, submit, keys, delay) before the driver exits it.
 * @param {{runDir: string, mode: string, claude?: string, label: string, replies: unknown[], sleep?: number, program?: SessionProgram,
 *   clear?: boolean, firstPrompt?: string, resumePrompt?: string, clearPrompt?: string,
 *   firstAnswer?: string, resumedAnswer?: string, clearedAnswer?: string, model?: string, timeoutMs?: number}} options
 */
export async function runClaudeTurns({ runDir, mode, claude, label, replies, sleep = 0, program, clear = false,
  firstPrompt = 'selection first', resumePrompt = 'selection resumed', clearPrompt = 'selection cleared',
  firstAnswer = 'selection first turn done', resumedAnswer = 'selection resumed turn done', clearedAnswer = 'selection cleared turn done',
  model = 'claude-haiku-5-5', timeoutMs = 120000 }) {
  requireThat(typeof label === 'string' && label.length > 0, 'runClaudeTurns needs a caller-supplied label');
  requireThat(Array.isArray(replies) && replies.length > 0, 'runClaudeTurns needs a caller-supplied stub reply program');
  if (program !== undefined) {
    requireThat(mode === 'print' ? Array.isArray(program.print) && program.print.length > 0 && !program.print[0].resume
      : typeof program.interactive === 'function', `the caller program has no ${mode} session`);
  }
  const root = resolve(runDir), home = join(root, 'home'), work = join(root, 'work');
  const executable = harnessPath(claude);
  const stub = await startStubModel({ runDir: root, replies });
  const owner = ownedProcesses({ timeoutMs });
  owner.onAbort(() => { void stub.stop(); });
  try {
    seedClaudeHome(home, work);
    const env = liveEnvironment({ home, port: stub.port, terminal: mode === 'interactive' });
    const driver = (/** @type {string} */ message) => writeFileSync(join(root, 'driver.log'), `${new Date().toISOString()} ${message}\n`, { flag: 'a', mode: 0o600 });
    const version = await owner.run(executable, ['--version'], { cwd: work, env, timeout: 10000 });
    requireThat(version.code === 0, `claude --version failed: ${version.stderr}`);
    writeFileSync(join(root, 'claude-version.txt'), version.stdout, { mode: 0o600 });
    const common = ['--setting-sources', 'user', '--model', model];

    if (mode === 'print') {
      await printTurns({ executable, args: common, env, cwd: work, root, owner, log: driver,
        turns: program?.print ?? [{ prompt: firstPrompt }, { prompt: resumePrompt, resume: true }] });
    } else if (mode === 'interactive' && program?.interactive) {
      const terminal = privateTmux({ root, label, owner, log: driver });
      try {
        const args = [common, '--permission-mode', 'default', '--debug', 'hooks', '--debug-file', join(root, 'debug-1.log')].flat();
        await terminal.start(['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable, ...args].map(shellQuote).join(' '), work);
        const has = (/** @type {string} */ text) => async () => (await terminal.pane()).includes(text);
        await program.interactive({ waitFor: terminal.waitFor, has, payload: (/** @type {string} */ event, /** @type {Record<string, unknown>} */ fields) => payloadSeen(root, event, fields),
          submit: terminal.submit, keys: terminal.keys, delay, snapshot: terminal.snapshot });
        await delay(Math.round(sleep * 1000) + 4000);
        await terminal.submit('/exit');
        await terminal.waitFor('session exit', async () => !(await terminal.alive()));
      } finally {
        terminal.close();
      }
    } else if (mode === 'interactive') {
      const terminal = privateTmux({ root, label, owner, log: driver });
      try {
        const round = async (/** @type {string} */ prompt, /** @type {string} */ answer, /** @type {string|null} */ resume, /** @type {number} */ number, /** @type {boolean} */ runClear = false) => {
          const args = [common, '--permission-mode', 'default', ...(resume ? ['--resume', resume] : []),
            '--debug', 'hooks', '--debug-file', join(root, `debug-${number}.log`)].flat();
          await terminal.start(['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable, ...args].map(shellQuote).join(' '), work);
          await terminal.waitFor('prompt ready', async () => (await terminal.pane()).includes('for shortcuts'));
          await terminal.submit(prompt);
          await terminal.waitFor('turn reply', async () => (await terminal.pane()).includes(answer));
          await delay(Math.round(sleep * 1000) + 4000);
          if (runClear) {
            await terminal.submit('/clear');
            await terminal.waitFor('SessionStart clear payload', payloadSeen(root, 'SessionStart', { source: 'clear' }), 60000);
            await delay(Math.round(sleep * 1000) + 1000);
            await terminal.waitFor('prompt ready after clear', async () => (await terminal.pane()).includes('for shortcuts'), 60000);
            await terminal.submit(clearPrompt);
            await terminal.waitFor('cleared turn reply', async () => (await terminal.pane()).includes(clearedAnswer), 60000);
            await delay(Math.round(sleep * 1000) + 4000);
          }
          await terminal.submit('/exit');
          await terminal.waitFor('session exit', async () => !(await terminal.alive()));
        };
        await round(firstPrompt, firstAnswer, null, 1, false);
        const projects = readdirSync(join(home, '.claude/projects'), { recursive: true, withFileTypes: true });
        const transcripts = projects.filter((entry) => entry.isFile() && /^[0-9a-f-]{36}\.jsonl$/.test(entry.name));
        requireThat(transcripts.length === 1, `expected one interactive transcript, found ${transcripts.length}`);
        await round(resumePrompt, resumedAnswer, transcripts[0].name.slice(0, -6), 2, clear);
      } finally {
        terminal.close();
      }
    } else {
      throw new Error(`unknown mode ${mode}`);
    }
    driver('done');
    return { runDir: root, mode, label, claude: executable, version: readFileSync(join(root, 'claude-version.txt'), 'utf8').trim() };
  } finally {
    owner.close();
    await stub.stop();
  }
}

/**
 * The agent id a Codex spawn_agent call returned (its output is `{"agent_id": …}`), for the wait_agent call
 * that keeps a `codex exec` parent turn open until the child stops.
 * @param {{functionCallOutputs: {callId: string, output: string}[]}} request @param {string} callId
 */
export function spawnedAgent(request, callId) {
  const output = request.functionCallOutputs.find((item) => item.callId === callId)?.output;
  let id;
  try { id = JSON.parse(output ?? '')?.agent_id; } catch {}
  requireThat(typeof id === 'string' && id.length > 0, `spawn_agent ${callId} returned no agent id: ${output}`);
  return id;
}

/**
 * Run the Codex routes selection session against a private CODEX_HOME whose hooks.json was prepared by
 * selection.mjs: a prompt calling an escalated exec_command (SessionStart, UserPromptSubmit, PreToolUse Bash,
 * PermissionRequest, Stop) and a second prompt calling spawn_agent (PreToolUse spawn_agent, SubagentStart,
 * SubagentStop, Stop). Interactive mode drives one TUI session in a private tmux server, approves the
 * escalation and ends with /quit (SessionEnd). Print mode runs the prompts as two `codex exec` turns, the
 * second resuming the first's thread, so SessionStart shows startup and resume and each turn ends with
 * SessionEnd; exec rejects the escalation itself, and the parent waits on its child (wait_agent), since
 * exec ends the process when the parent's turn ends.
 * @param {{runDir: string, codex?: string, label: string, mode?: string, sleep?: number, timeoutMs?: number}} options
 */
export async function runCodexTurns({ runDir, codex, label, mode = 'interactive', sleep = 0, timeoutMs = 120000 }) {
  requireThat(typeof label === 'string' && label.length > 0, 'runCodexTurns needs a caller-supplied label');
  requireThat(['interactive', 'print'].includes(mode), 'runCodexTurns runs in interactive or print mode');
  const [{ assistantMessage, completed, functionCall, responseCreated, startScriptedProvider }, { probeEnvironment }] = await Promise.all([
    import('../codex-question/provider.mjs'),
    import('../codex-question/private-server.mjs'),
  ]);
  const root = resolve(runDir), work = join(root, 'work'), requests = join(root, 'requests');
  mkdirSync(work, { recursive: true, mode: 0o700 });
  mkdirSync(requests, { recursive: true, mode: 0o700 });
  const executable = harnessPath(codex, 'codex');
  let n = 0;
  /** @param {any} r */
  const route = (r) => {
    n++;
    const say = (/** @type {string} */ text) => [responseCreated(`r${n}`), assistantMessage(`m${n}`, text), completed(`r${n}`)];
    const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) => {
      const found = r.toolNames.find((/** @type {any} */ t) => t.name === name);
      return found ? [responseCreated(`r${n}`), functionCall(id, name, args, found.namespace ?? undefined), completed(`r${n}`)] : say(`no ${name} tool`);
    };
    const answered = (/** @type {string} */ id) => r.functionCallOutputs.some((/** @type {any} */ o) => o.callId === id);
    const last = r.userTexts.filter((/** @type {string} */ t) => !t.startsWith('<hook_prompt')).at(-1) ?? '';
    if (r.userTexts.some((/** @type {string} */ t) => t.includes('CHILD-TASK'))) return say('child task done');
    if (last.includes('selection routes: spawn a child')) {
      if (!answered('spawn-routes')) return call('spawn-routes', 'spawn_agent', { message: 'CHILD-TASK: reply and stop' });
      if (mode === 'print' && !answered('wait-routes')) return call('wait-routes', 'wait_agent', { targets: [spawnedAgent(r, 'spawn-routes')], timeout_ms: 120000 });
      return say('selection routes spawn done');
    }
    if (last.includes('selection routes: run the command')) {
      if (!answered('allow-routes')) return call('allow-routes', 'exec_command', {
        cmd: 'touch selection-probe-routes.txt', sandbox_permissions: 'require_escalated', justification: 'selection probe',
      });
      return say('selection routes turn done');
    }
    return say('selection routes reply');
  };
  const provider = await startScriptedProvider({ script: Array.from({ length: 400 }, () => route), onBody: (index, body) => {
    writeFileSync(join(requests, `${String(index).padStart(3, '0')}-responses.json`), JSON.stringify(body), { mode: 0o600 });
  } });
  const owner = ownedProcesses({ timeoutMs });
  owner.onAbort(() => { void provider.close().catch(() => {}); });
  try {
    const env = { ...probeEnvironment(root), TERM: 'xterm-256color', LANG: 'C.UTF-8' };
    for (const dir of [env.HOME, env.CODEX_HOME, env.XDG_RUNTIME_DIR, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), codexConfigToml(work, provider.baseUrl), { mode: 0o600 });
    const driver = (/** @type {string} */ message) => writeFileSync(join(root, 'driver.log'), `${new Date().toISOString()} ${message}\n`, { flag: 'a', mode: 0o600 });
    const version = await owner.run(executable, ['--version'], { cwd: work, env, timeout: 10000 });
    requireThat(version.code === 0, `codex --version failed: ${version.stderr}`);
    writeFileSync(join(root, 'codex-version.txt'), version.stdout, { mode: 0o600 });
    if (mode === 'print') {
      await codexExecTurns({ executable, args: [], env, cwd: work, root, owner, log: driver,
        turns: [{ prompt: 'selection routes: run the command' }, { prompt: 'selection routes: spawn a child', resume: true }] });
      await delay(Math.round(sleep * 1000));
      driver('done');
      return { runDir: root, mode, label, codex: executable, version: version.stdout.trim() };
    }
    const terminal = privateTmux({ root, label, owner, log: driver });
    try {
      const command = ['env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executable,
        '--dangerously-bypass-hook-trust', '--no-alt-screen'].map(shellQuote).join(' ');
      await terminal.start(command, work);
      const has = (/** @type {string} */ text) => async () => (await terminal.pane()).includes(text);
      const seen = (/** @type {string} */ event, /** @type {Record<string, unknown>} */ fields = {}) => payloadSeen(root, event, fields);
      await terminal.waitFor('prompt ready', has('for shortcuts'), 60000);
      await terminal.snapshot('start');
      // Codex fires SessionStart lazily when the first prompt is submitted, not at idle TUI startup.
      await terminal.submit('selection routes: run the command');
      await terminal.waitFor('approval prompt', has('Would you like to run'), 90000);
      await terminal.waitFor('SessionStart payload', seen('SessionStart'), 30000);
      await terminal.waitFor('PermissionRequest payload', seen('PermissionRequest'), 60000);
      await terminal.snapshot('approval');
      await terminal.keys('Enter');
      await terminal.waitFor('turn done', has('selection routes turn done'), 120000);
      await terminal.waitFor('Stop payload', seen('Stop'), 60000);
      await terminal.snapshot('turn');
      await terminal.submit('selection routes: spawn a child');
      await terminal.waitFor('parent turn after spawn', has('selection routes spawn done'), 120000);
      await terminal.snapshot('child');
      await terminal.waitFor('SubagentStart payload', seen('SubagentStart'), 60000);
      await terminal.waitFor('SubagentStop payload', seen('SubagentStop'), 60000);
      await terminal.waitFor('prompt ready', has('for shortcuts'), 120000);
      await delay(Math.round(sleep * 1000) + 2000);
      await terminal.submit('/quit');
      await terminal.waitFor('session exit', async () => !(await terminal.alive()), 90000);
    } finally {
      terminal.close();
    }
    driver('done');
    return { runDir: root, mode: 'interactive', label, codex: executable, version: readFileSync(join(root, 'codex-version.txt'), 'utf8').trim() };
  } finally {
    owner.close();
    await provider.close();
  }
}
