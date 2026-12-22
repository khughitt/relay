import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { main } from '../../bin/relay.js';
import { LINE_LIMIT } from '../../src/serve/lines.js';
import { cliEnv } from '../fixtures/cli-interaction.js';
import { HANDLE } from '../fixtures/interaction.js';
import { tempState } from '../fixtures/relay-state.js';

/** The CLI in-process with no service running, as the local user unless `who` says otherwise. */
async function cli(p, args, who = { status: 'outside', nativeSession: null }) {
  let stderr = '';
  const sink = (fn) => new Writable({ write: (chunk, _encoding, done) => { fn(String(chunk)); done(); } });
  const status = await main(['--json', 'quiet-host', ...args], { env: cliEnv(p), stdin: Readable.from([]), whoami: async () => who,
    stdout: sink(() => {}), stderr: sink((text) => { stderr += text; }) });
  return { status, stderr };
}
const times = ['--deadline', '100', '--expires-at', '200'];

test('hold flags and the exemption file are checked before the service is contacted', async (t) => {
  // Break caught: with relay serve down, a bad flag or file read as SERVE_UNAVAILABLE.
  const p = await tempState(t), id = randomUUID();
  const malformed = join(p.stateDir, 'malformed.json'), oversized = join(p.stateDir, 'oversized.json'), valid = join(p.stateDir, 'valid.json');
  await writeFile(malformed, '{"member":');
  await writeFile(oversized, `"${'x'.repeat(LINE_LIMIT)}"`);
  await writeFile(valid, 'null');
  for (const [args, status, message] of [
    [['open', id, '--expires-at', '200'], 2, /--deadline needs a nonnegative integer/],
    [['open', id, '--deadline', '100'], 2, /--expires-at needs a nonnegative integer/],
    [['open', id, '--deadline', 'soon', '--expires-at', '200'], 2, /--deadline needs a nonnegative integer/],
    [['extend', id, '--expires-at', '200'], 2, /--revision needs a nonnegative integer/],
    [['extend', id, '--revision', '1'], 2, /--expires-at needs a nonnegative integer/],
    [['open', id, ...times, '--exemption', malformed], 2, /--exemption must be valid JSON/],
    [['open', id, ...times, '--exemption', oversized], 1, /INPUT_TOO_LARGE/],
    [['open', id, ...times, '--exemption', join(p.stateDir, 'absent.json')], 1, /ENOENT/],
    [['open', id, ...times, '--exemption', valid], 1, /SERVE_UNAVAILABLE/],
    [['extend', id, '--revision', '1', '--expires-at', '200'], 1, /SERVE_UNAVAILABLE/],
    [['close', id], 1, /SERVE_UNAVAILABLE/],
  ]) {
    const result = await cli(p, args);
    assert.equal(result.status, status, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, message, args.join(' '));
  }
});

test('an agent opening or extending a hold is refused before its flags are read', async (t) => {
  const p = await tempState(t), id = randomUUID();
  const agent = { status: 'resolved', agent: { id: 'claude-code:test', scope: 'root', process: HANDLE } };
  for (const args of [['open', id], ['extend', id], ['open', id, ...times, '--exemption', join(p.stateDir, 'absent.json')]]) {
    const result = await cli(p, args, agent);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FORBIDDEN/, args.join(' '));
  }
});
