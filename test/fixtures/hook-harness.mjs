// A stand-in for Claude Code's hook selection in qualification tests: run every command hook whose group
// matcher selects the invocation, with the native payload on stdin. `ignoreMatchers` models a harness
// that fires every group of the event, so isolation checks can be shown to fail.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const MATCHER_FIELD = { SessionStart: 'source', SessionEnd: 'reason', Notification: 'notification_type', PreToolUse: 'tool_name' };

/** @param {string} settingsFile @param {Record<string, unknown>} payload @param {{ignoreMatchers?: boolean, env?: Record<string, string>}} [options] */
export function fireHooks(settingsFile, payload, { ignoreMatchers = false, env } = {}) {
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const event = String(payload.hook_event_name), field = MATCHER_FIELD[event];
  const input = JSON.stringify(payload);
  for (const group of settings.hooks[event] ?? []) {
    const matcher = group.matcher;
    const selected = ignoreMatchers || !matcher || matcher === '*' || (field !== undefined && matcher.split('|').includes(payload[field]));
    if (!selected) continue;
    for (const hook of group.hooks) {
      const result = spawnSync('/bin/sh', ['-c', hook.command], { input, env: env ?? { PATH: process.env.PATH ?? '/usr/bin:/bin' }, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`hook failed: ${result.stderr}`);
    }
  }
}
