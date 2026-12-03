// A contract probe host for tests: a scratch relay state directory, an injected clock, the fixture probe
// process in place of a harness, recorded notices instead of notify-send, named settings files, and relay's
// process view (injectable, to show a reused pid).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessOps } from '../../src/bus/proc.js';

const FIXTURE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'fixtures/contract-probe.mjs');

/**
 * @param {{root: string, clock?: {now: Date}, behaviour?: {args: string[]}, settings?: string[], committed?: Record<string, any>, deadlineMs?: number, processOps?: any}} options
 */
export function fixtureHost({ root, clock = { now: new Date('2026-12-04T10:00:00Z') }, behaviour = { args: ['crash'] }, settings = [], committed = {}, deadlineMs = 60000,
  processOps = createProcessOps() }) {
  const notices = [], logs = [], launches = [];
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, RELAY_STATE_DIR: join(root, 'state') };
  const host = {
    env, now: () => new Date(clock.now), pid: process.pid, processOps, deadlineMs, proc: '/proc', platform: process.platform,
    command: (run) => { launches.push(run); return [process.execPath, FIXTURE, ...behaviour.args, run.runDir]; },
    childEnv: (runDir) => ({ PATH: env.PATH, HOME: join(runDir, 'home') }),
    notify: (alarm) => { notices.push(alarm); return true; },
    settingsFiles: (store) => [...settings, ...store.cutovers.map((cutover) => cutover.target)],
    readSettings: (file) => readFileSync(file, 'utf8'),
    committed: (harness) => committed[harness] ?? null,
    log: (line) => { logs.push(line); },
  };
  return { host, env, notices, logs, launches, clock, behaviour };
}
