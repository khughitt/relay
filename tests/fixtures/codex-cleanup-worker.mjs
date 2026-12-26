// A test file run in its own process by cleanup.test.js: its teardown fails or comes late, and the
// process must still end by itself.
import test from 'node:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { openCodexConnector } from '../../src/serve/codex/connector.js';
import { cleanup } from './cleanup.js';
import { serverFixture, until } from './codex-server.js';

async function connect(t, f) {
  const connector = await openCodexConnector(f.options);
  cleanup(t, () => connector.close());
}
const cases = {
  async unremovable(t) {
    const f = await serverFixture(t);
    await connect(t, f);
    await until(() => f.count('initialize') === 1, 5000);
    const locked = join(f.state.stateDir, 'locked');
    await mkdir(locked);
    await writeFile(join(locked, 'file'), '');
    await chmod(locked, 0o500);
  },
  async late(t) {
    const f = await serverFixture(t);
    await pause(400);
    await connect(t, f);
  },
};
const name = process.env.CLEANUP_CASE;
test(name, { timeout: name === 'late' ? 200 : 10000 }, cases[name]);
