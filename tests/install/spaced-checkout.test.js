import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { subscriberConfig, tempState } from '../fixtures/relay-state.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

test('the retired OpenCode install is unavailable when the checkout path has spaces', async t => {
  const base = await tempState(t);
  const root = join(base.stateDir, 'relay checkout (wip)');
  for (const entry of ['bin', 'src', 'integrations', 'node_modules', 'package.json'])
    await fs.cp(join(ROOT, entry), join(root, entry), { recursive: true });
  const subscribers = join(base.stateDir, 'subscribers.json');
  await fs.writeFile(subscribers, JSON.stringify(subscriberConfig([])), { mode: 0o600 });
  const r = spawnSync(process.execPath, [join(root, 'bin', 'relay.js'), 'install', '--json',
    '--harness', 'opencode', '--config-dir', base.stateDir, '--subscribers', subscribers], {
      encoding: 'utf8', env: { HOME: base.stateDir, PATH: '/usr/bin:/bin', RELAY_STATE_DIR: base.stateDir },
    });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  await assert.rejects(fs.access(join(base.stateDir, 'opencode.json')), { code: 'ENOENT' });
});
