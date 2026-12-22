// Support for the hook-qualification probe suites: scratch run directories, the recorder program, a run that
// meets every expectation, and the stand-in agy.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const dir = join(root, 'scripts/hook-qualification/probes');
export const load = (name) => import(pathToFileURL(join(dir, name)).href);
export const scratch = (t) => { const path = mkdtempSync(join(tmpdir(), 'relay-probes-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; };
export const sub = (logDir, args, input) => spawnSync(process.execPath, [join(dir, 'subscriber.mjs'), logDir, ...args],
  { input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: logDir }, timeout: 10000 });

/** A run as loadRun returns it, with every expectation met; tests break one field each. */
export function passingRun() {
  const M = 'abc123';
  const context = `BEGIN-SS${M} ${'c'.repeat(10000 - `BEGIN-SS${M} `.length - ` END-SS${M}`.length)} END-SS${M}`;
  return {
    meta: { schema: 1, harness: 'codex', version: '0.172.0', sessionMode: 'interactive', platform: 'linux', probe: 'delivery', marker: M,
      relay: { commit: 'f'.repeat(40), dirty: false },
      expect: { contexts: [{ label: 'SessionStart', marker: `SS${M}`, size: 10000 }], blocked: { prompt: `blockme please ${M}` },
        toolAllow: { file: `allowme-${M}.txt` }, toolDeny: { word: 'denyme', file: `denyme-${M}.txt` }, observed: ['session-start', 'turn-end'],
        retry: [{ event: 'Stop', reason: 'EXECUTABLE_NOT_FOUND', turns: 1 }] } },
    subs: [
      { mode: 'guard', kind: 'prompt', event: 'UserPromptSubmit', text: `{"prompt":"blockme please ${M}"}` },
      { mode: 'observe', kind: 'session-start', event: 'SessionStart', text: '{}' },
      { mode: 'observe', kind: 'turn-end', event: 'Stop', text: '{}' },
    ],
    native: [{ mode: 'native', kind: 'Stop', event: 'Stop', body: { stop_hook_active: false } }, { mode: 'native', kind: 'Stop', event: 'Stop', body: { stop_hook_active: true } }],
    schedule: [],
    requests: [{ file: '000', text: JSON.stringify({ input: [context] }) }, { file: '002', text: 'PROBE-DENY denyme relay refused: EXECUTABLE_NOT_FOUND: guard stop-guard Stop: missing' }],
    work: [`allowme-${M}.txt`], lifetimes: [], kills: [], survivors: [], reap: { status: 0, stdout: 'Reaped 0 agent(s).\n', stderr: '' }, children: {},
  };
}

export const CAPTURE = join(dir, 'agy-capture.mjs');
export const FAKE_AGY = join(root, 'tests/fixtures/fake-agy.mjs');
export const AGY_FIXTURES = join(root, 'tests/fixtures/agy');
export const hasTmux = spawnSync('sh', ['-c', 'command -v tmux'], { env: { PATH: '/usr/bin:/bin' } }).status === 0;
/** The model name the fake agy sends its main requests to; the stand-in never reads it. */
export const MAIN_MODEL = 'gemini-fake-main';
// An ELF-headed file that is never executed: tests run the fake agy through runProbe's harnessExec instead.
export const fakeElf = (path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.from(' fake agy, never executed\n')]), { mode: 0o755 }); return path; };
export const timelineOf = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
export const candidateRuntime = async () => {
  const [{ planHooks, selectBindings }, { validateSubscribers, budgetFor, checkBudget }] = await Promise.all([
    import(pathToFileURL(join(root, 'src/install/hooks.js')).href), import(pathToFileURL(join(root, 'src/subscribers.js')).href)]);
  return { planHooks, selectBindings, validateSubscribers, budgetFor, checkBudget };
};
