// A stand-in for the agy binary in probe-CLI tests, run as `node fake-agy.mjs MAIN_MODEL [--version]`. It never
// reaches a real model or the host's ~/.gemini: it reads the probe's hooks file under $HOME, fires its bare
// command entries through /bin/sh as agy would (SessionStart on the first prompt, Stop after each answer,
// a Stop re-fire at executionNum 1 when a Stop entry replies `continue`), and talks to the Gemini stand-in
// at $GOOGLE_GEMINI_BASE_URL: one main request per answer and one auxiliary title request. `/quit` exits.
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
const conversationId = randomUUID();
const brain = join(home, '.gemini/antigravity-cli/brain', conversationId);
const base = { artifactDirectoryPath: brain, conversationId, modelName: mainModel, transcriptPath: join(brain, '.system_generated/logs/transcript_full.jsonl'), workspacePaths: [process.cwd()] };

/** Runs every entry of one event in order and returns their parsed replies. */
function fire(event, extra) {
  return (group[event] ?? []).map((entry) => {
    const result = spawnSync('/bin/sh', ['-c', entry.command], { input: JSON.stringify({ ...base, hookEventName: event, ...extra }), env: process.env,
      encoding: 'utf8', timeout: (entry.timeout ?? 30) * 1000 });
    try { return JSON.parse(result.stdout); } catch { return null; }
  });
}

async function ask(model, contents) {
  const response = await fetch(`${process.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/${model}:streamGenerateContent?alt=sse`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ systemInstruction: { parts: [{ text: 'fake agy system' }] }, contents }) });
  const text = await response.text();
  return text.split('\n\n').filter((chunk) => chunk.startsWith('data: ')).flatMap((chunk) => JSON.parse(chunk.slice(6)).candidates[0].content.parts)
    .map((part) => part.text ?? '').join('');
}

/** @type {any[]} */
const contents = [];
let started = false;
process.stdout.write('fake agy ready\n> ');
const lines = createInterface({ input: process.stdin, terminal: false });
for await (const line of lines) {
  const prompt = line.trim();
  if (prompt === '/quit') break;
  if (!prompt) continue;
  if (!started) {
    started = true;
    for (const reply of fire('SessionStart', { lastUserInput: prompt })) {
      for (const step of reply?.injectSteps ?? []) contents.push({ role: 'user', parts: [{ text: step.systemMessage.systemMessage }] });
    }
  }
  contents.push({ role: 'user', parts: [{ text: prompt }] });
  for (let executionNum = 0; ; executionNum++) {
    const answer = await ask(mainModel, contents);
    contents.push({ role: 'model', parts: [{ text: answer }] });
    if (executionNum === 0) await ask('gemini-fake-lite', [{ role: 'user', parts: [{ text: `title for: ${prompt}` }] }]);
    process.stdout.write(`${answer}\n`);
    const replies = fire('Stop', { lastUserInput: prompt, error: '', executionNum, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
    const held = replies.find((reply) => reply?.decision === 'continue');
    if (!held || executionNum >= 1) break;
    contents.push({ role: 'user', parts: [{ text: held.reason }] });
  }
  process.stdout.write('> ');
}
process.exit(0);
