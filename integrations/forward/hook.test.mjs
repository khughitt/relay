import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnHook } from './hook.js';

const settings = { bin: '/selected release/relay.js', subscribersPath: '/private folder/file.json' };

test('invalid pins always reject asynchronously before spawn', async () => {
  let calls = 0;
  const spawnFn = () => { calls++; throw new Error('unexpected spawn'); };
  for (const key of ['bin', 'subscribersPath', 'node']) {
    for (const value of [null, undefined, 1, '', 'relative', '/bad\0path']) {
      const result = spawnHook('pi', 'agent_start', {}, { ...settings, [key]: value }, { spawnFn });
      await assert.rejects(result, { code: 'INVALID_CONFIG' });
    }
  }
  for (const options of [undefined, null, {}, [], { bin: '/relay' }]) {
    await assert.rejects(spawnHook('pi', 'agent_start', {}, options, { spawnFn }), { code: 'INVALID_CONFIG' });
  }
  for (const node of [undefined, null, 'relative']) {
    const pins = Object.assign(Object.create({ node }), settings);
    await assert.rejects(spawnHook('pi', 'agent_start', {}, pins, { spawnFn }), { code: 'INVALID_CONFIG' });
  }
  assert.equal(calls, 0);
});

function childRunner(t, program, timeoutMs) {
  const home = mkdtempSync(join(tmpdir(), 'forward-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const spawnFn = (bin, argv, options) => {
    const child = spawn(process.execPath, ['-e', program], { ...options, env: { HOME: home, PATH: '/usr/bin:/bin' } });
    calls.push({ bin, argv, options, child });
    return child;
  };
  return { calls, spawnFn, timeoutMs };
}

test('exact executable and shell-free arguments, JSON stdin and no argv override', async t => {
  const args = ['hook', '--harness', 'pi', '--subscribers', settings.subscribersPath, 'session_start'];
  for (const pins of [settings, { ...settings, node: '/pinned node' }]) {
    const runner = childRunner(t, `
      const data = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      if (data.session_id !== 's1' || data.cwd !== '/repo') process.exitCode = 9;
    `);
    await spawnHook('pi', 'session_start', { session_id: 's1', cwd: '/repo' }, { ...pins, args: ['--version'] }, runner);
    const [{ bin, argv, options }] = runner.calls;
    assert.equal(bin, pins.node ?? settings.bin);
    assert.deepEqual(argv, pins.node ? [settings.bin, ...args] : args);
    assert.equal(options.shell, false);
    assert.deepEqual(options.stdio, ['pipe', 'ignore', 'pipe']);
    await assert.rejects(spawnHook('pi', 'session_start', {}, pins, runner), /exited 9/);
  }
});

test('an inherited interpreter is read once and selects the pinned executable', async t => {
  let reads = 0;
  const pins = Object.assign(Object.create({ get node() { reads++; return '/pinned/node'; } }), settings);
  const runner = childRunner(t, "process.stdin.resume()");
  await spawnHook('pi', 'session_start', {}, pins, runner);
  assert.equal(reads, 1);
  assert.equal(runner.calls[0].bin, '/pinned/node');
  assert.equal(runner.calls[0].argv[0], settings.bin);
});

test('failed spawn never retries a fallback', async t => {
  const runner = childRunner(t, '');
  await assert.rejects(spawnHook('pi', 'session_start', {}, settings, {
    spawnFn: (...args) => {
      runner.calls.push(args);
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  }), { code: 'PROCESS_UNAVAILABLE' });
  assert.equal(runner.calls.length, 1);
});

test('stderr is bounded, timeout kills the child and diagnostics stay private', async t => {
  for (const [program, code, timeout] of [
    ["process.stderr.write('PRIVATE'); process.exitCode=3", 'PROCESS_UNAVAILABLE', 5000],
    ["process.stderr.write('x'.repeat(65537)); setInterval(()=>{},1000)", 'INPUT_TOO_LARGE', 5000],
    ['setInterval(()=>{},1000)', 'INPUT_TIMEOUT', 200],
  ]) {
    const runner = childRunner(t, program, timeout);
    await assert.rejects(spawnHook('pi', 'agent_start', {}, settings, runner), error =>
      error.code === code && !error.message.includes('PRIVATE'));
    const [{ child }] = runner.calls;
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('exit', resolve));
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  }
});

test('timeout settles even when a grandchild retains the stderr pipe', async t => {
  const runner = childRunner(t, `
    require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},900)'],{
      env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' }, stdio:['ignore','ignore',2]
    });
    setInterval(()=>{},1000);
  `, 150);
  const started = performance.now();
  await assert.rejects(spawnHook('pi', 'agent_start', {}, settings, runner), { code: 'INPUT_TIMEOUT' });
  assert.ok(performance.now() - started < 600, 'an inherited pipe must not extend the timeout');
});
