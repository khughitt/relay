// Deterministic process boundary used by the real-socket proof.
import { readFile, appendFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';

async function configuration() {
  return JSON.parse(await readFile(join(process.env.HOME, 'verifier.json'), 'utf8'));
}
let input = '';
for await (const bytes of process.stdin) input += bytes;
const request = JSON.parse(input);
const config = await configuration();
await appendFile(join(process.env.HOME, 'calls'), JSON.stringify(request) + '\n');
if (config.waitForRelease && request.call === 'observe') {
  await writeFile(join(process.env.HOME, 'observing'), 'yes');
  while ((await configuration()).waitForRelease) await delay(5);
}
if (config.offline) process.exit(1);
if (request.call === 'authorize') process.stdout.write(JSON.stringify({ request, authorized: !config.deny }));
if (request.call === 'coverage') process.stdout.write(JSON.stringify({ request, coverage: config.coverage }));
if (request.call === 'observe') {
  const observation = { ...config.observation, ...config.members?.[request.member.agentId] };
  if (config.requireWaits && request.waits.length !== config.requireWaits) observation.load = 'busy';
  process.stdout.write(JSON.stringify({ request, observation }));
}
