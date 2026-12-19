// Shared setup for the dispatch suites (tests/dispatch*.test.js): subscriber builders and an in-process hook call.
import test from 'node:test';
import { Readable } from 'node:stream';
import { access } from 'node:fs/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchHook } from '../../src/dispatch.js';

const fixture = new URL('subscriber.js', import.meta.url).pathname;
export const argv = (mode, ...rest) => ['node', fixture, mode, ...rest];
// Subscribers run in the event cwd and resolve against it, so the payload cwd is a real, non-repository directory.
export const CWD = realpathSync(mkdtempSync(join(tmpdir(), 'relay-cwd-')));
test.after(() => rmSync(CWD, { recursive: true, force: true }));
export const guard = (name, mode, over = {}) => ({ name, role: 'guard', kinds: ['before-tool'], harnesses: ['claude-code', 'codex'], argv: argv(mode, ...(over.file ? [over.file] : [])), timeoutMs: 3000, ...over, file: undefined });
export const observer = (name, mode, over = {}) => ({ name, role: 'observer', registry: 'snapshot', kinds: ['before-tool'], argv: argv(mode, ...(over.file ? [over.file] : [])), timeoutMs: 3000, ...over, file: undefined });
export const strip = (s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined));
export const payload = (over = {}) => JSON.stringify({ session_id: 'sess', cwd: CWD, tool_name: 'Bash', tool_input: { command: 'echo PRIVATE_COMMAND' }, ...over });
export const local = { resolveSessionPid: () => process.pid, gitContext: async () => ({ remote: null, repoRoot: null }) };
export async function hook(p, { harness = 'claude-code', nativeEvent = 'PreToolUse', body = payload(), outerMs, subscribersPath = p.subscribersPath, deps = {} } = {}) {
  return dispatchHook({ harness, nativeEvent, input: Readable.from([Buffer.from(body)]), outerMs, subscribersPath }, { paths: p, applyOptions: local, ...deps });
}
export const absent = async (path) => access(path).then(() => false, () => true);
export const published = { snapshot: { schema: 2, generation: '00000000-0000-4000-8000-000000000000', revision: 1, agents: {} }, changed: true, reaped: [], diagnostics: [] };
