import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const service = new URL('../../../scripts/hook-qualification/notice-service.mjs', import.meta.url).href;

test('the notice sender ends with its runner, even one killed at its wall bound', { skip: process.platform !== 'linux' }, async (t) => {
  // Break caught: a sender on its own long timer outlives a SIGKILLed route by weeks.
  const stateDir = mkdtempSync(join(tmpdir(), 'rq-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const script = `import { openNoticeService } from ${JSON.stringify(service)};
await openNoticeService({ relay: ${JSON.stringify(root)}, stateDir: ${JSON.stringify(stateDir)}, harness: 'codex', sessionId: 's' });
process.stdout.write('open\\n'); setInterval(() => {}, 1000);`;
  const env = { PATH: '/usr/bin:/bin', HOME: stateDir };
  const holder = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  await once(holder.stdout, 'data');
  const [sender] = spawnSync('ps', ['-o', 'pid=', '--ppid', String(holder.pid)], { encoding: 'utf8', env }).stdout.trim().split(/\s+/).map(Number);
  assert.ok(sender > 0, 'the service holds one sender process');
  t.after(() => { try { process.kill(sender, 'SIGKILL'); } catch {} });
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  for (let i = 0; i < 100 && existsSync(`/proc/${sender}`); i++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(existsSync(`/proc/${sender}`), false, 'the sender outlived its runner');
});
