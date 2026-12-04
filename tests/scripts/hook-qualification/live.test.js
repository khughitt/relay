import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const selection = join(root, 'scripts/hook-qualification/selection.mjs');
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'relay-live-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const childEnv = (home) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

test('the shared local stub serves scripted replies and captures requests without credentials', async (t) => {
  // Break caught: a live probe that skips the stub server or drops request evidence cannot be repeated safely.
  const runDir = scratch(t);
  const { startStubModel } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/live.mjs')).href);
  const stub = await startStubModel({ runDir, replies: [{ text: 'first local reply' }, { text: 'second local reply' }] });
  t.after(() => stub.stop());
  assert.ok(stub.port > 0);
  const post = async () => {
    const response = await fetch(`http://127.0.0.1:${stub.port}/v1/messages`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'stub', stream: false, tools: [{ name: 'Bash' }] }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await post()).content[0].text, 'first local reply');
  assert.equal((await post()).content[0].text, 'second local reply');
  await stub.stop();
  assert.ok(readdirSync(join(runDir, 'requests')).filter((file) => file.includes('POST_v1_messages')).length >= 2);
});

test('a stub that never becomes ready is killed and reaped before startup fails', async (t) => {
  // Break caught: readiness rejection without child cleanup leaves pipes, IPC and a live stub behind.
  const runDir = scratch(t);
  const module = join(runDir, 'never-ready.mjs');
  writeFileSync(module, "import { writeFileSync } from 'node:fs'; import { join } from 'node:path'; writeFileSync(join(process.argv[3], 'stub.pid'), String(process.pid)); setInterval(() => {}, 1000);");
  const { startStubModel } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/live.mjs')).href);
  let stub, error;
  try { stub = await startStubModel({ runDir, replies: [{ text: 'never used' }], stubModule: module, readyTimeoutMs: 250 }); }
  catch (caught) { error = caught; }
  if (stub) await stub.stop();
  assert.ok(error, 'readiness must fail instead of returning a usable stub');
  const pid = Number(readFileSync(join(runDir, 'requests', 'stub.pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('the shared driver accepts a caller label and arbitrary stub reply programs', async (t) => {
  // Break caught: reading selection's probe.json and hardcoding text replies blocks the other live probes.
  const runDir = scratch(t);
  mkdirSync(join(runDir, 'home/.claude'), { recursive: true });
  mkdirSync(join(runDir, 'work'), { recursive: true });
  const fake = join(runDir, 'fake-claude.mjs');
  writeFileSync(fake, "#!/usr/bin/env node\nif (process.argv.includes('--version')) console.log('fake'); else console.log(JSON.stringify({session_id:'generic'}));\n", { mode: 0o755 });
  const replies = [{ tool: 'Bash', input: { command: 'true' } }, { error: 529 }];
  const { runClaudeTurns } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/live.mjs')).href);
  const result = await runClaudeTurns({ runDir, mode: 'print', claude: fake, label: 'generic-probe', replies });
  assert.equal(result.label, 'generic-probe');
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'script.json'), 'utf8')), replies);
});

test('selection run shares the print-mode driver and emits verdict-compatible recorder evidence', (t) => {
  // Break caught: a second selection-only session driver can drift from the reusable live-probe path.
  const dir = scratch(t);
  const fake = join(dir, 'fake-claude.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
if (process.argv.includes('--version')) { console.log('9.9.9-fake'); process.exit(0); }
const settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
for (const event of ['SessionStart', 'Stop']) {
  for (const group of settings.hooks[event] ?? []) for (const hook of group.hooks) {
    const payload = JSON.stringify({ session_id: 'fake-session', hook_event_name: event, source: process.argv.includes('--resume') ? 'resume' : 'startup', cwd: process.cwd() });
    const result = spawnSync('/bin/sh', ['-c', hook.command], { input: payload, env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: 'utf8' });
    if (result.status !== 0) { process.stderr.write(result.stderr); process.exit(1); }
  }
}
process.stdout.write(JSON.stringify({ session_id: 'fake-session' }));
`, { mode: 0o755 });
  const settings = join(dir, 'source.json');
  writeFileSync(settings, JSON.stringify({ hooks: {
    SessionStart: [{ matcher: 'startup|resume', hooks: [{ type: 'command', command: '/bin/native-start', timeout: 600 }] }],
    Stop: [{ hooks: [{ type: 'command', command: '/bin/native-stop', timeout: 600 }] }],
  } }));
  const runDir = join(dir, 'run');
  const env = childEnv(dir);
  const run = spawnSync(process.execPath, [selection, 'run', '--settings', settings, '--output', runDir,
    '--side', 'baseline', '--mode', 'print', '--claude', fake], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(readFileSync(join(runDir, 'claude-version.txt'), 'utf8').trim(), '9.9.9-fake');
  const verdict = spawnSync(process.execPath, [selection, 'verdict', runDir], { encoding: 'utf8', env });
  assert.equal(verdict.status, 0, verdict.stderr || verdict.stdout);
  assert.match(verdict.stdout, /SessionStart .*PASS/);
  assert.match(verdict.stdout, /Stop .*PASS/);
});

test('selection run --program routes drives print turns and leaves print-only gaps to the verdict', async (t) => {
  // Break caught: a driver that only runs the fixed startup/resume pair cannot elicit the six other routes.
  const dir = scratch(t);
  const fixture = pathToFileURL(join(root, 'tests/fixtures/hook-harness.mjs')).href;
  const fake = join(dir, 'fake-claude.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireHooks } from ${JSON.stringify(fixture)};
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.335 (Claude Code)'); process.exit(0); }
appendFileSync(join(process.env.HOME, 'argv.log'), JSON.stringify(argv) + '\\n');
const settings = join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), resume = argv.includes('--resume');
const common = { session_id: 'fake-session', transcript_path: '/t/fake-session.jsonl', cwd: process.cwd() };
const fire = (payload) => fireHooks(settings, { ...common, ...payload });
fire({ hook_event_name: 'SessionStart', source: resume ? 'resume' : 'startup' });
fire({ hook_event_name: 'UserPromptSubmit', prompt: argv.at(-1) });
if (!resume) {
  fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'true', description: 'selection probe' } });
  fire({ hook_event_name: 'Stop', stop_hook_active: false });
} else {
  fire({ hook_event_name: 'StopFailure', error: 'invalid_request' });
}
fire({ hook_event_name: 'SessionEnd', reason: 'other' });
process.stdout.write(JSON.stringify({ session_id: 'fake-session', is_error: resume }));
process.exit(resume ? 1 : 0);
`, { mode: 0o755 });
  const { sixRouteSettings } = await import(pathToFileURL(join(root, 'tests/fixtures/six-routes.mjs')).href);
  const settings = join(dir, 'settings.json');
  writeFileSync(settings, JSON.stringify(sixRouteSettings()));
  const runDir = join(dir, 'run'), env = childEnv(dir);
  const run = spawnSync(process.execPath, [selection, 'run', '--settings', settings, '--output', runDir, '--side', 'baseline',
    '--mode', 'print', '--program', 'routes', '--claude', fake], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'probe.json'), 'utf8')), { side: 'baseline', sleep: 0, mode: 'print', program: 'routes' });
  const turns = readFileSync(join(runDir, 'home', 'argv.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1].slice(turns[1].indexOf('--resume'), turns[1].indexOf('--resume') + 2), ['--resume', 'fake-session']);
  assert.match(readFileSync(join(runDir, 'driver.log'), 'utf8'), /print turn 2 rc=1/);
  const verdict = (route) => spawnSync(process.execPath, [selection, 'verdict', '--route', route, '--version', '2.1.335', '--mode', 'print', runDir], { encoding: 'utf8', env });
  for (const route of ['UserPromptSubmit', 'StopFailure', 'SessionEnd']) assert.equal(verdict(route).status, 0, `${route}: ${verdict(route).stdout}`);
  assert.match(verdict('PreToolUse').stdout, /case AskUserQuestion: not shown FAIL/);
  assert.match(verdict('Notification:idle_prompt').stdout, /case idle_prompt: not shown FAIL/);
  const unknown = spawnSync(process.execPath, [selection, 'run', '--settings', settings, '--output', join(dir, 'other'), '--side', 'baseline',
    '--mode', 'print', '--program', 'nonesuch', '--claude', fake], { encoding: 'utf8', env });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown --program; choose from routes/);
});

const tmux = spawnSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).status === 0;

test('selection run --program routes drives one interactive session through its prompts', { skip: tmux ? false : 'tmux is not installed' }, async (t) => {
  // Break caught: the interactive program's permission, idle, Escape and exit steps must reach a real terminal.
  const dir = scratch(t);
  const fixture = pathToFileURL(join(root, 'tests/fixtures/hook-harness.mjs')).href;
  const fake = join(dir, 'fake-tui.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { join } from 'node:path';
import { fireHooks } from ${JSON.stringify(fixture)};
if (process.argv.includes('--version')) { console.log('2.1.335 (Claude Code)'); process.exit(0); }
const settings = join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
const fire = (payload) => fireHooks(settings, { session_id: 'tui', transcript_path: '/t/tui.jsonl', cwd: process.cwd(), ...payload });
const say = (text) => process.stdout.write(text + '\\r\\n');
let state = 'prompt', line = '';
fire({ hook_event_name: 'SessionStart', source: 'startup' });
say('? for shortcuts');
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u001b' && state === 'ask') { state = 'prompt'; say('Interrupted'); continue; }
    if (ch !== '\\r') { line += ch; continue; }
    const text = line; line = '';
    if (state === 'permission') {
      state = 'prompt'; fire({ hook_event_name: 'Stop', stop_hook_active: false }); say('selection routes turn done');
      fire({ hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
      continue;
    }
    if (text === '/exit') { fire({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }); process.exit(0); }
    fire({ hook_event_name: 'UserPromptSubmit', prompt: text });
    if (text.endsWith('run the command')) {
      fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'true', description: 'selection probe' } });
      say('Do you want to proceed?'); state = 'permission';
      fire({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    } else if (text.endsWith('ask')) {
      fire({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_2', tool_input: { questions: [] } }); state = 'ask';
    } else if (text.endsWith('fail')) {
      fire({ hook_event_name: 'StopFailure', error: 'invalid_request' }); say('API Error: 400');
    }
  }
});
`, { mode: 0o755 });
  const { sixRouteSettings } = await import(pathToFileURL(join(root, 'tests/fixtures/six-routes.mjs')).href);
  const settings = join(dir, 'settings.json');
  writeFileSync(settings, JSON.stringify(sixRouteSettings()));
  const runDir = join(dir, 'run'), env = childEnv(dir);
  const run = spawnSync(process.execPath, [selection, 'run', '--settings', settings, '--output', runDir, '--side', 'baseline',
    '--mode', 'interactive', '--program', 'routes', '--claude', fake], { encoding: 'utf8', env, timeout: 90000 });
  assert.equal(run.status, 0, `${run.stderr || run.stdout}\n${readFileSync(join(runDir, 'driver.log'), 'utf8')}`);
  const verdict = (route) => spawnSync(process.execPath, [selection, 'verdict', '--route', route, '--version', '2.1.335', '--mode', 'interactive', runDir], { encoding: 'utf8', env });
  for (const route of ['UserPromptSubmit', 'PreToolUse', 'Notification:idle_prompt', 'Notification:permission_prompt', 'StopFailure', 'SessionEnd']) {
    const result = verdict(route);
    assert.equal(result.status, 0, `${route}: ${result.stdout}`);
  }
});
