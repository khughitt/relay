// A contract probe host for tests: a scratch relay state directory, an injected clock, the fixture probe
// process in place of a harness, recorded notices instead of notify-send, named settings files, and relay's
// process view (injectable, to show a reused pid). HOME is the root unless `home` names another directory,
// so a settings file can lie outside it; `promoteTo` maps a harness to its shared observations file. `settings` are
// the untyped --settings files (Claude Code and Codex, with the store's cutover targets) and `agySettings` those
// declared agy=FILE, the only files an agy alarm reads, as the real host gives them.
import { readFileSync } from 'node:fs';
import { outsideHome, wiringFiles } from '../../scripts/hook-qualification/contract/alarms.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessOps } from '../../src/bus/proc.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'contract-probe.mjs');

/**
 * @param {{root: string, home?: string, hostname?: string, promoteTo?: Record<string, string>, clock?: {now: Date}, behaviour?: {args: string[]}, settings?: string[],
 *   agySettings?: string[], committed?: Record<string, any>, deadlineMs?: number, processOps?: any}} options
 */
export function fixtureHost({ root, home = root, hostname = 'host-a', promoteTo = {}, clock = { now: new Date('2026-12-04T10:00:00Z') }, behaviour = { args: ['crash'] }, settings = [],
  agySettings = [], committed = {}, deadlineMs = 60000, processOps = createProcessOps() }) {
  const notices = [], logs = [], launches = [];
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, RELAY_STATE_DIR: join(root, 'state') };
  const host = {
    env, now: () => new Date(clock.now), pid: process.pid, processOps, deadlineMs, proc: '/proc', platform: process.platform, hostname, promoteTo,
    outsideHome: (file) => outsideHome(file, home),
    command: (run) => { launches.push(run); return [process.execPath, FIXTURE, ...behaviour.args, run.runDir]; },
    childEnv: (runDir) => ({ PATH: env.PATH, HOME: join(runDir, 'home') }),
    notify: (alarm) => { notices.push(alarm); return true; },
    settingsFiles: (store, harness) => wiringFiles({ settings, agy: agySettings }, store, harness),
    readSettings: (file) => readFileSync(file, 'utf8'),
    committed: (harness) => committed[harness] ?? null,
    log: (line) => { logs.push(line); },
  };
  return { host, env, notices, logs, launches, clock, behaviour };
}
