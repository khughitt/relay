// A stand-in for the agy binary in probe-CLI tests, run as `node fake-agy.mjs MAIN_MODEL [--version]`. It never
// reaches a real model or the host's ~/.gemini: it reads the probe's hooks file under $HOME, fires its bare
// command entries through /bin/sh as agy would (SessionStart on the first prompt, PreInvocation before each
// main model call with its invocationNum and initialNumSteps, Stop after each answer, a Stop re-fire at
// executionNum 1 when a Stop entry replies `continue`), adds SessionStart and PreInvocation `injectSteps` to the
// conversation, and talks to the Gemini stand-in at $GOOGLE_GEMINI_BASE_URL: main requests, which declare run_command, for each answer and one
// auxiliary title request, which declares no tool, per turn. A run_command function call prints an approval prompt, runs on the next input
// line (Enter) and returns its output to the model. `/new` starts a new conversation (a fresh conversationId, whose
// first prompt fires SessionStart again). `/quit` exits.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [mainModel, ...args] = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('agy 1.6.1\n'); process.exit(0); }
process.title = 'agy';

const home = /** @type {string} */ (process.env.HOME);
const file = JSON.parse(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8'));
const [group] = Object.values(file);
/** The payload fields every hook of one conversation carries. */
const conversation = () => {
  const conversationId = randomUUID(), brain = join(home, '.gemini/antigravity-cli/brain', conversationId);
  return { artifactDirectoryPath: brain, conversationId, modelName: mainModel, transcriptPath: join(brain, '.system_generated/logs/transcript_full.jsonl'), workspacePaths: [process.cwd()] };
};
let base = conversation();

/**
 * Runs one event's entries in order and returns their parsed replies; a `continue` reply skips the entries after it, as agy 1.6.2 does.
 * `exec` makes the command the process a timeout signals on every host: some dash builds (Ubuntu 24.04's) fork even a lone command.
 */
function fire(event, extra) {
  const replies = [];
  for (const entry of group[event] ?? []) {
    const result = spawnSync('/bin/sh', ['-c', `exec ${entry.command}`], { input: JSON.stringify({ ...base, hookEventName: event, ...extra }), env: process.env,
      encoding: 'utf8', timeout: (entry.timeout ?? 30) * 1000 });
    let reply = null;
    try { reply = JSON.parse(result.stdout); } catch { /* an empty reply allows */ }
    replies.push(reply);
    if (reply?.decision === 'continue') break;
  }
  return replies;
}

/** The model's reply parts. */
async function ask(model, contents, tools = []) {
  const response = await fetch(`${process.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/${model}:streamGenerateContent?alt=sse`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ systemInstruction: { parts: [{ text: 'fake agy system' }] }, contents, ...(tools.length ? { tools: [{ functionDeclarations: tools }] } : {}) }) });
  const text = await response.text();
  return text.split('\n\n').filter((chunk) => chunk.startsWith('data: ')).flatMap((chunk) => JSON.parse(chunk.slice(6)).candidates[0].content.parts);
}

/** @type {any[]} */
let contents = [];
/** Adds a hook reply's injectSteps to the conversation. */
const inject = (replies) => { for (const reply of replies) for (const step of reply?.injectSteps ?? []) contents.push({ role: 'user', parts: [{ text: step.systemMessage.systemMessage }] }); };
let started = false;
process.stdout.write('fake agy ready\n> ');
const input = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
const nextLine = async () => { const { value, done } = await input.next(); return done ? null : value; };
session: for (let line; (line = await nextLine()) !== null;) {
  const prompt = line.trim();
  if (prompt === '/quit') break;
  if (!prompt) continue;
  if (prompt === '/new') { base = conversation(); contents = []; started = false; process.stdout.write('new conversation\n> '); continue; }
  if (!started) {
    started = true;
    inject(fire('SessionStart', { lastUserInput: prompt }));
  }
  contents.push({ role: 'user', parts: [{ text: prompt }] });
  const initialNumSteps = contents.length;
  let invocationNum = 0, titled = false;
  for (let executionNum = 0; ; executionNum++) {
    let answer = '';
    for (;;) {
      inject(fire('PreInvocation', { lastUserInput: prompt, invocationNum, initialNumSteps }));
      invocationNum += 1;
      const parts = await ask(mainModel, contents, [{ name: 'run_command' }]);
      contents.push({ role: 'model', parts });
      if (!titled) { titled = true; await ask('gemini-fake-lite', [{ role: 'user', parts: [{ text: `title for: ${prompt}` }] }]); }
      const call = parts.find((part) => part.functionCall)?.functionCall;
      if (!call) { answer = parts.map((part) => part.text ?? '').join(''); break; }
      process.stdout.write(`Requesting permission for: ${call.args?.CommandLine}\nRun this command?\n> 1. Yes, run command\n`);
      if ((await nextLine()) === null) break session;
      const ran = spawnSync('/bin/sh', ['-c', String(call.args?.CommandLine ?? '')], { cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: 60000 });
      contents.push({ role: 'user', parts: [{ functionResponse: { name: call.name, response: { output: ran.stdout, exitCode: ran.status } } }] });
    }
    process.stdout.write(`${answer}\n`);
    const replies = fire('Stop', { lastUserInput: prompt, error: '', executionNum, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
    const held = replies.find((reply) => reply?.decision === 'continue');
    if (!held || executionNum >= 1) break;
    contents.push({ role: 'user', parts: [{ text: held.reason }] });
  }
  process.stdout.write('> ');
}
process.exit(0);
