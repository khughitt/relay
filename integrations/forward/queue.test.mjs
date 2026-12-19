import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from './queue.js';

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

// The `await null` inside the `run` functions below is LOAD-BEARING, and a type checker will tell
// you it is a no-op. It is a no-op to the TYPE and not to the SCHEDULE: it yields a microtask, which
// is the only way an unserialized queue could interleave its jobs and be caught doing it. Delete it
// and these tests keep passing against a queue that runs everything concurrently.

test('jobs run in enqueue order, one at a time', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi', run: async (e) => { await null; seen.push(e); }, report: () => {} });
  q.push('session.busy');
  q.push('permission.pending');
  await q.push('session.idle');
  assert.deepEqual(seen, ['session.busy', 'permission.pending', 'session.idle']);
});

test('a job that rejects is reported, naming the event and the reason', async () => {
  const reported = [];
  const q = createQueue({ harness: 'pi',
    run: async (e) => { if (e === 'session.busy') throw Object.assign(new Error('private'), {code:'EAGAIN'}); },
    report: (m) => reported.push(m),
  });
  await q.push('session.busy');
  assert.equal(reported.length, 1);
  assert.match(reported[0], /session\.busy/);
  assert.match(reported[0], /EAGAIN/);
});

test('a failure does not poison the queue — later events still run, in order', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi',
    run: async (e) => { seen.push(e); if (e === 'session.busy') throw new Error('boom'); },
    report: () => {},
  });
  q.push('session.busy');
  q.push('permission.pending');
  await q.push('session.idle');
  assert.deepEqual(seen, ['session.busy', 'permission.pending', 'session.idle']);
});

test('a failed event is skipped, not retried', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi',
    run: async (e) => { seen.push(e); throw new Error('always fails'); },
    report: () => {},
  });
  await q.push('session.busy');
  assert.deepEqual(seen, ['session.busy']);   // once. not twice, not forever.
});

test('dispose runs last', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi', run: async (e) => { await null; seen.push(e); }, report: () => {} });
  q.push('session.busy');
  q.push('session.idle');
  await q.close('dispose');
  assert.deepEqual(seen, ['session.busy', 'session.idle', 'dispose']);
});

test('dispose runs even if every job before it failed', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi',
    run: async (e) => { seen.push(e); if (e !== 'dispose') throw new Error('boom'); },
    report: () => {},
  });
  q.push('session.busy');
  q.push('permission.pending');
  await q.close('dispose');
  assert.deepEqual(seen, ['session.busy', 'permission.pending', 'dispose']);
});

test('nothing may be enqueued after dispose', async () => {
  const q = createQueue({ harness: 'pi', run: async () => {}, report: () => {} });
  await q.close('dispose');
  assert.throws(() => q.push('session.busy'), /closed/);
});

test('a reporter that throws does not stop the queue', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi',
    run: async (e) => { seen.push(e); if (e === 'session.busy') throw new Error('boom'); },
    report: () => { throw new Error('the toast itself failed'); },
  });
  q.push('session.busy');       // fails -> report() is called -> report() throws
  await q.push('session.idle'); // must still run
  assert.deepEqual(seen, ['session.busy', 'session.idle']);
});

test('a reporter that REJECTS does not stop the queue, and dispose still runs', async () => {
  const seen = [];
  const q = createQueue({ harness: 'pi',
    run: async (e) => { seen.push(e); if (e !== 'dispose') throw new Error('boom'); },
    report: async () => { throw new Error('toast rejected during teardown'); },
  });
  q.push('session.busy');
  await q.close('dispose');
  assert.deepEqual(seen, ['session.busy', 'dispose']);
});
