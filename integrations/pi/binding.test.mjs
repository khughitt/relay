import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bind } from './binding.js';

// pi gives each extension instance one ExtensionAPI and every handler a context; nothing else here is pi.
function fakePi() {
  const handlers = new Map();
  return { on: (name, handler) => { assert.ok(!handlers.has(name), name); handlers.set(name, handler); }, handlers,
    emit: (event, ctx) => handlers.get(event.type)?.(event, ctx) };
}
const ctx = (id = 's1', cwd = '/proj', idle = true) => ({ cwd, sessionManager: { getSessionId: () => id }, isIdle: () => idle });
function bound(options = {}) {
  const pi = fakePi(), calls = [], reported = [];
  bind(pi, { spawn: async (event, payload) => { calls.push([event, payload.session_id, payload.cwd]); }, report: (m) => reported.push(m), ...options });
  return { pi, calls, reported, events: () => calls.map(([event]) => event) };
}
const assistant = (stopReason) => ({ role: 'assistant', stopReason });
const started = (options) => { const b = bound(options); b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx()); return b; };
const settle = async (pi, messages, aborted = false) => {
  pi.emit({ type: 'agent_start' }, ctx());
  pi.emit({ type: 'agent_end', messages }, ctx());
  pi.emit({ type: 'agent_settled', aborted }, ctx());
};

test('a session reports its start, its work and its end, keyed by its own id and cwd', async () => {
  const b = bound();
  b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx('s1', '/a'));
  await settle(b.pi, [assistant('stop')]);
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx('s1', '/a'));
  assert.deepEqual(b.calls, [['session_start', 's1', '/a'], ['agent_start', 's1', '/proj'], ['agent_settled', 's1', '/proj'], ['session_shutdown', 's1', '/a']]);
});

test('no handler returns a value, so pi never reads one as a result', async () => {
  const b = bound();
  for (const event of [{ type: 'session_start', reason: 'startup' }, { type: 'agent_start' }, { type: 'agent_end', messages: [] }, { type: 'agent_settled', aborted: false }]) {
    assert.equal(b.pi.emit(event, ctx()), undefined, event.type);
  }
  assert.equal(await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx()), undefined);
});

test('an abort and a failed run are told apart from a finished one', async () => {
  for (const [messages, aborted, expected] of [
    [[assistant('stop')], false, 'agent_settled'],
    [[assistant('aborted')], true, 'agent_settled:aborted'],
    [[assistant('error')], true, 'agent_settled:aborted'],
    [[assistant('toolUse'), assistant('error')], false, 'agent_settled:error'],
    [[assistant('error'), { role: 'user' }, assistant('stop')], false, 'agent_settled'],
    [[], false, 'agent_settled'],
  ]) {
    const b = started();
    await settle(b.pi, messages, aborted);
    await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
    assert.equal(b.events()[2], expected);
  }
});

test('an error pi retried, or one from an earlier run, does not mark the next settle', async () => {
  const b = started();
  b.pi.emit({ type: 'agent_start' }, ctx());
  b.pi.emit({ type: 'agent_end', messages: [assistant('error')] }, ctx());
  b.pi.emit({ type: 'agent_start' }, ctx());
  b.pi.emit({ type: 'agent_end', messages: [assistant('stop')] }, ctx());
  b.pi.emit({ type: 'agent_settled', aborted: false }, ctx());
  await settle(b.pi, [assistant('error')]);
  await settle(b.pi, [assistant('stop')]);
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  assert.deepEqual(b.events(), ['session_start', 'agent_start', 'agent_start', 'agent_settled', 'agent_start', 'agent_settled:error', 'agent_start', 'agent_settled', 'session_shutdown']);
});

// pi's SDK loads extensions for a session it never starts or shuts down; its runs are not a live session.
test('nothing is forwarded before the session starts', async () => {
  const b = bound();
  await settle(b.pi, [assistant('stop')]);
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  assert.deepEqual(b.calls, []);
});

test('a reload during a run keeps the session working', async () => {
  for (const [idle, expected] of [[false, 'agent_start'], [true, 'session_start']]) {
    const b = bound();
    b.pi.emit({ type: 'session_start', reason: 'reload' }, ctx('s1', '/p', idle));
    await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
    assert.deepEqual(b.events(), [expected, 'session_shutdown']);
  }
});

// Each hook may take five seconds: a stuck registry must not hold pi for the whole backlog.
test('a shutdown waits briefly for queued events, then keeps only the one running and the end', async () => {
  for (const [reason, expected] of [['quit', ['session_start', 'session_shutdown']], ['reload', ['session_start']]]) {
    const gates = []; const seen = [];
    const b = bound({ patienceMs: 20, spawn: (event) => { seen.push(event); return event === 'session_shutdown' ? Promise.resolve() : new Promise((resolve) => gates.push(resolve)); } });
    b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx());
    for (let i = 0; i < 4; i++) await settle(b.pi, [assistant('stop')]);
    const done = b.pi.emit({ type: 'session_shutdown', reason }, ctx());
    await new Promise((resolve) => setTimeout(resolve, 60));
    gates.shift()(); await done;
    assert.deepEqual(seen, expected, reason);
  }
});

test('new, resume and fork end the session; a reload does not, and waits for what is queued', async () => {
  for (const reason of ['quit', 'new', 'resume', 'fork']) {
    const b = bound();
    b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx());
    await b.pi.emit({ type: 'session_shutdown', reason }, ctx());
    assert.deepEqual(b.events(), ['session_start', 'session_shutdown'], reason);
  }
  let release; const held = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const b = bound({ spawn: async (event) => { await held; seen.push(event); } });
  b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx());
  let drained = false;
  const done = b.pi.emit({ type: 'session_shutdown', reason: 'reload' }, ctx()).then(() => { drained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  release(); await done;
  assert.deepEqual(seen, ['session_start']);
});

// Quitting mid-turn: pi emits session_shutdown before it aborts the run.
test('events after the shutdown are ignored, so a late settle cannot recreate the row', async () => {
  const b = bound();
  b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx());
  const done = b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  b.pi.emit({ type: 'agent_settled', aborted: true }, ctx());
  b.pi.emit({ type: 'agent_start' }, ctx());
  await done;
  b.pi.emit({ type: 'agent_settled', aborted: true }, ctx());
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  assert.deepEqual(b.events(), ['session_start', 'session_shutdown']);
  assert.deepEqual(b.reported, []);
});

test('the payload is read when the event arrives, before pi invalidates the context', async () => {
  const b = bound();
  let id = 's1';
  b.pi.emit({ type: 'session_start', reason: 'startup' }, { cwd: '/p', sessionManager: { getSessionId: () => id } });
  id = 's2';
  await b.pi.emit({ type: 'session_shutdown', reason: 'fork' }, ctx('s1', '/p'));
  assert.deepEqual(b.calls.map(([, session]) => session), ['s1', 's1']);
});

test('a failing hook or a broken context is reported by code and never reaches pi', async () => {
  const b = bound({ spawn: async () => { throw Object.assign(new Error('PRIVATE'), { code: 'INPUT_TIMEOUT' }); } });
  b.pi.emit({ type: 'session_start', reason: 'startup' }, ctx());
  b.pi.emit({ type: 'agent_start' }, { get cwd() { throw new Error('PRIVATE stale context'); }, sessionManager: ctx().sessionManager });
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  assert.deepEqual([...b.reported].sort(), ['relay: pi agent_start INVALID_INPUT', 'relay: pi session_shutdown INPUT_TIMEOUT', 'relay: pi session_start INPUT_TIMEOUT']);
});

test('a malformed agent_end is reported and clears the previous error', async () => {
  const b = started();
  b.pi.emit({ type: 'agent_end', messages: [assistant('error')] }, ctx());
  b.pi.emit({ type: 'agent_end' }, ctx());
  b.pi.emit({ type: 'agent_settled', aborted: false }, ctx());
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  assert.deepEqual(b.reported, ['relay: pi agent_end INVALID_INPUT']);
  assert.deepEqual(b.events(), ['session_start', 'agent_settled', 'session_shutdown']);
});

test('a malformed agent_settled is reported and the previous error is consumed', async () => {
  const b = started();
  b.pi.emit({ type: 'agent_end', messages: [assistant('error')] }, ctx());
  b.pi.emit({ type: 'agent_settled', get aborted() { throw new Error('broken event'); } }, ctx());
  b.pi.emit({ type: 'agent_settled', aborted: false }, ctx());
  await b.pi.emit({ type: 'session_shutdown', reason: 'quit' }, ctx());
  assert.deepEqual(b.reported, ['relay: pi agent_settled INVALID_INPUT']);
  assert.deepEqual(b.events(), ['session_start', 'agent_settled', 'session_shutdown']);
});

test('a malformed shutdown is reported and drains the queue without publishing an end', async () => {
  const b = started();
  b.pi.emit({ type: 'agent_start' }, ctx());
  await b.pi.emit({ type: 'session_shutdown', get reason() { throw new Error('broken event'); } }, ctx());
  b.pi.emit({ type: 'agent_start' }, ctx());
  assert.deepEqual(b.reported, ['relay: pi session_shutdown INVALID_INPUT']);
  assert.deepEqual(b.events(), ['session_start', 'agent_start']);
});

test('the extension binds only in a process pi has named its own', async () => {
  const { bind: factory } = await import('./index.js');
  const title = process.title;
  try {
    for (const [name, handlers] of [['node', []], ['pi', ['agent_end', 'agent_settled', 'agent_start', 'session_shutdown', 'session_start']], ['pi-rpc', ['agent_end', 'agent_settled', 'agent_start', 'session_shutdown', 'session_start']]]) {
      process.title = name;
      const pi = fakePi();
      const valid = { bin: '/relay.js', subscribersPath: '/config/subscribers.json' };
      if (name !== 'node') {
        for (const pins of [undefined, null, {}, { ...valid, bin: 'local' }, { ...valid, node: null },
          Object.assign(Object.create({ node: null }), valid), Object.assign(Object.create({ node: undefined }), valid),
          { ...valid, node: undefined }, { ...valid, subscribersPath: '/bad\0file' }]) {
          assert.throws(() => factory(pi, pins), { code: 'INVALID_CONFIG' });
          assert.equal(pi.handlers.size, 0);
        }
      }
      let reads = 0;
      const inherited = Object.assign(Object.create({ get node() { reads++; return '/pinned/node'; } }), valid);
      const other = fakePi();
      factory(other, inherited);
      assert.equal(reads, name === 'node' ? 0 : 1);
      assert.deepEqual([...other.handlers.keys()].sort(), handlers);
      assert.equal(factory(pi, name === 'node' ? undefined : valid), undefined);
      assert.deepEqual([...pi.handlers.keys()].sort(), handlers, name);
    }
  } finally { process.title = title; }
});
