import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { main } from '../../bin/relay.js';
import { cliEnv, runCli, serveCli } from '../fixtures/cli-interaction.js';
import { tempState } from '../fixtures/relay-state.js';

async function outsideCli(p, args, input, nativeSession = null) {
  let stdout = '', stderr = '';
  const to = append => new Writable({ write: (chunk, _encoding, done) => { append(chunk.toString()); done(); } });
  const status = await main(args, {
    env: cliEnv(p), whoami: async () => ({ status:'outside', nativeSession }),
    stdin: Readable.from(input ? [input] : []),
    stdout: to(chunk => { stdout += chunk; }), stderr: to(chunk => { stderr += chunk; }),
  });
  return { status, stdout, stderr };
}

test('the CLI opens an informational broadcast, reports empty inventory and hides it from the inbox', async (t) => {
  const p = await tempState(t);
  await serveCli(t, p, { RELAY_BROADCAST_ADMISSION: '1' });
  const id = randomUUID();
  const proposal = JSON.stringify({ purpose: 'information', deadline: Date.now() + 60_000, text: 'Read this notice.' });
  const open = () => outsideCli(p, ['broadcast', 'open', id, '--file', '-'], proposal);
  const first = await open();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), JSON.parse((await open()).stdout));
  const status = await outsideCli(p, ['broadcast', 'status', id]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).close.reason, 'empty');
  assert.equal(JSON.parse(status.stdout).verdict, 'incomplete');
  const hidden = runCli(p, ['--json', 'inbox', 'show', id]);
  assert.equal(hidden.status, 1);
  assert.match(hidden.stderr, /NOT_FOUND/);
  const detached = await outsideCli(p, ['--json', 'broadcast', 'status', id], undefined, { harness:'codex', sessionId:randomUUID() });
  assert.equal(detached.status, 1);
  assert.match(detached.stderr, /NO_SESSION/);
});

test('a broadcast command missing a required flag is a usage error before its caller is resolved', async (t) => {
  // Break caught: outside an agent session, the missing flag was reported as NO_SESSION.
  const p = await tempState(t), id = randomUUID(), revision = ['--revision', '1'];
  const run = (args) => outsideCli(p, ['--json', 'broadcast', ...args], '{');
  for (const [args, message] of [
    [['open', id], /broadcast open needs --file/],
    [['received', id], /--revision needs a positive integer/],
    [['accept', id, ...revision], /a decision needs --receipt-id/],
    [['decline', id, ...revision, '--receipt-id', id], /a decline needs --reason/],
    [['close', id], /--revision needs a positive integer/],
    [['check', id], /--revision needs a positive integer/],
    [['open', id, '--file', '-'], /broadcast input must be valid JSON/],
  ]) {
    const result = await run(args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, message, args.join(' '));
  }
  for (const args of [['received', id, ...revision], ['accept', id, ...revision, '--receipt-id', id]]) {
    const result = await run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /NO_SESSION/, args.join(' '));
  }
});
