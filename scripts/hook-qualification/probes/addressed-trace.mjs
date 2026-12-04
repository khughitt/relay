// @ts-check
// The hook command the addressed pilot wires into Claude Code. It records what the native harness sent,
// runs relay's hook and records the reply. Every traced hook loads this module, so keep its imports small.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapterFor } from '../../../src/adapters/index.js';
import { createProcessOps } from '../../../src/bus/proc.js';
import { isEntry } from '../entry.mjs';
import { relayDiagnostics } from './addressed-judge.mjs';

const relay = join(resolve(dirname(fileURLToPath(import.meta.url)), '../../..'), 'bin', 'relay.js');

/** Writes a record whole: the driver reads these files while hooks and fixture steps write them. */
export const write = (/** @type {string} */ file, /** @type {unknown} */ value) => {
  const temp = `${file}.writing`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
};

/** A wrapper run by the native harness. Its input observation precedes relay processing. */
function trace(/** @type {string} */ config, /** @type {string} */ evidence, /** @type {string} */ outerMs, /** @type {string} */ event, /** @type {string} */ label) {
  const raw = readFileSync(0, 'utf8'), payload = JSON.parse(raw), key = join(evidence, randomUUID());
  const pid = adapterFor('claude-code').resolveSessionPid();
  let handle = null;
  if (pid !== null) {
    try { handle = createProcessOps().handleOf(pid); } catch { /* The trace records the missing binding below. */ }
  }
  const recorded = process.env.RELAY_PILOT_HIDE_STOP !== '1' || event !== 'Stop';
  if (recorded) write(`${key}.start.json`, { event, label, session: `claude-code:${payload.session_id}`, handle,
    retry: payload.stop_hook_active ?? null, started: Date.now() });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME, RELAY_STATE_DIR: process.env.RELAY_STATE_DIR };
  const result = spawnSync(process.execPath, [relay, 'hook', '--harness', 'claude-code', '--outer-ms', outerMs, '--subscribers', config, event],
    { env, input: raw, encoding: 'utf8', timeout: Number(outerMs), maxBuffer: 128 * 1024 });
  let reply = null;
  try { reply = result.stdout?.trim() ? JSON.parse(result.stdout) : result.status === 0 ? { decision: 'allow' } : null; } catch {}
  const diagnostics = relayDiagnostics(result.stderr ?? '', reply, result.status);
  const diagnostic = diagnostics.find((line) => /^ADDRESSED_DELIVERY_FAILED: /.test(line)) ?? null;
  if (recorded) write(`${key}.finish.json`, { status: result.status, reply, diagnostic, diagnostics, finished: Date.now() });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  process.exitCode = result.status ?? 1;
}

if (isEntry(import.meta.url)) {
  const [config, evidence, outerMs, event, label] = process.argv.slice(2);
  trace(config, evidence, outerMs, event, label);
}
