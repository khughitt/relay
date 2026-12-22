import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGeminiStub, markersIn, requestText } from '../../../../scripts/hook-qualification/probes/gemini-stub.mjs';

const MAIN = 'gemini-main';
const AUX = 'gemini-flash-aux';
const route = model => `/v1beta/models/${model}:streamGenerateContent?alt=sse`;
const TOOLS = [{ functionDeclarations: [{ name: 'run_command' }] }];
/** Posts to the stand-in; a request on the MAIN route declares tools, as agy's agent requests do. */
const post = (stub, path, body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], ...(path === route(MAIN) ? { tools: TOOLS } : {}) }) =>
  fetch(`${stub.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sseEvents = text => text.split('\n\n').filter(Boolean).map(chunk => {
  assert.match(chunk, /^data: /);
  return JSON.parse(chunk.slice('data: '.length));
});
const scratch = () => mkdtempSync(join(tmpdir(), 'gemini-stub-'));
const lines = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

async function withStub(options, run) {
  const dir = scratch();
  const stub = await startGeminiStub({ dir, ...options });
  try { await run(stub, dir); } finally { await stub.stop(); rmSync(dir, { recursive: true, force: true }); }
}

test('serves a text reply as SSE on loopback', async () => {
  await withStub({ script: () => ({ text: 'hello there' }) }, async stub => {
    assert.match(stub.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await post(stub, route(MAIN));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const events = sseEvents(await res.text());
    const parts = events.flatMap(e => e.candidates[0].content.parts);
    assert.equal(parts.map(p => p.text).join(''), 'hello there');
    assert.equal(events.at(-1).candidates[0].finishReason, 'STOP');
  });
});

test('serves a functionCall reply', async () => {
  await withStub({ script: () => ({ functionCall: { name: 'run_command', args: { command: 'ls' } } }) }, async stub => {
    const events = sseEvents(await (await post(stub, route(MAIN))).text());
    const parts = events.flatMap(e => e.candidates[0].content.parts);
    assert.deepEqual(parts.find(p => p.functionCall).functionCall, { name: 'run_command', args: { command: 'ls' } });
  });
});

test('a hold never ends until stop()', async () => {
  const dir = scratch();
  const stub = await startGeminiStub({ dir, script: () => ({ hold: true }) });
  try {
    let settled = false;
    const pending = post(stub, route(MAIN)).then(r => r.text()).then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(settled, false);
    await stub.stop();
    await pending;
    assert.equal(settled, true);
  } finally { await stub.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('answers 404 for every other path and method and never calls the script', async () => {
  let calls = 0;
  await withStub({ script: () => { calls += 1; return { text: 'x' }; } }, async stub => {
    for (const path of ['/', '/v1/responses', '/v1beta/models', '/v1beta/models/m:generateContent', '/v1beta/models/:streamGenerateContent',
      '/v1beta/models/a/b:streamGenerateContent', '/x/v1beta/models/m:streamGenerateContent']) {
      assert.equal((await post(stub, path)).status, 404, path);
    }
    assert.equal((await fetch(`${stub.url}${route(MAIN)}`)).status, 404);
    assert.equal(calls, 0);
  });
});

test('logs each request as model-<n>.json with main false when it declares no tools, whatever the model', async () => {
  await withStub({ script: () => ({ text: 'ok' }) }, async (stub, dir) => {
    const body1 = { contents: [{ role: 'user', parts: [{ text: 'one' }] }], tools: TOOLS };
    await (await post(stub, route(MAIN), body1)).text();
    await (await post(stub, route(MAIN), { contents: [], tools: [{ functionDeclarations: [] }] })).text();
    const first = JSON.parse(readFileSync(join(dir, 'model-1.json'), 'utf8'));
    assert.deepEqual(first, { route: `/v1beta/models/${MAIN}:streamGenerateContent?alt=sse`, model: MAIN, main: true, body: body1 });
    const second = JSON.parse(readFileSync(join(dir, 'model-2.json'), 'utf8'));
    assert.equal(second.model, MAIN);
    assert.equal(second.main, false);
    assert.equal(existsSync(join(dir, 'model-3.json')), false);
  });
});

test('passes the script the request and numbers requests from 1', async () => {
  const seen = [];
  await withStub({ script: request => { seen.push(request); return { text: 't' }; } }, async stub => {
    await (await post(stub, route(MAIN), { contents: [], tools: TOOLS, marker: 1 })).text();
    await (await post(stub, route(AUX), { contents: [] })).text();
    assert.deepEqual(seen.map(r => [r.n, r.model, r.main]), [[1, MAIN, true], [2, AUX, false]]);
    assert.deepEqual(seen[0].body, { contents: [], tools: TOOLS, marker: 1 });
  });
});

test('appends one timeline line per request on receipt, in arrival order', async () => {
  const dir = scratch();
  const timeline = join(dir, 'timeline.jsonl');
  const stub = await startGeminiStub({ dir, timeline, script: () => ({ text: 'ok' }) });
  try {
    await (await post(stub, route(MAIN))).text();
    await (await post(stub, route(AUX))).text();
    await post(stub, '/nope');
    await (await post(stub, route(MAIN))).text();
    const entries = lines(timeline);
    assert.deepEqual(entries.map(({ source, n, main }) => ({ source, n, main })), [
      { source: 'model', n: 1, main: true }, { source: 'model', n: 2, main: false }, { source: 'model', n: 3, main: true }]);
    for (const entry of entries) assert.equal(typeof entry.at, 'number');
    assert.ok(entries[0].at <= entries[1].at && entries[1].at <= entries[2].at);
  } finally { await stub.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('writes the timeline line on receipt, before a held response is released', async () => {
  const dir = scratch();
  const timeline = join(dir, 'timeline.jsonl');
  const stub = await startGeminiStub({ dir, timeline, script: () => ({ hold: true }) });
  try {
    const pending = post(stub, route(MAIN)).then(r => r.text(), () => '');
    for (let i = 0; i < 50 && !existsSync(timeline); i += 1) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(lines(timeline).map(({ source, n, main }) => ({ source, n, main })), [{ source: 'model', n: 1, main: true }]);
    await stub.stop();
    await pending;
  } finally { await stub.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('a request it cannot read is on the timeline as a main request with no log, once, and stop() reports it', async () => {
  // Break caught: a truncated or non-JSON request leaving no evidence, so a verdict reads the run as if agy never sent it.
  const dir = scratch();
  const timeline = join(dir, 'timeline.jsonl');
  const stub = await startGeminiStub({ dir, timeline, script: () => ({ text: 'ok' }) });
  try {
    const res = await fetch(`${stub.url}${route(MAIN)}`, { method: 'POST', body: '{"contents": [' });
    assert.equal(res.status, 500);
    await res.text();
    await (await post(stub, route(MAIN))).text();
    assert.deepEqual(lines(timeline).map(({ source, n, main }) => ({ source, n, main })), [{ source: 'model', n: 1, main: true }, { source: 'model', n: 2, main: true }]);
    assert.equal(existsSync(join(dir, 'model-1.json')), false);
    await assert.rejects(stub.stop(), /JSON/);
  } finally { await stub.stop().catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
});

test('fails explicitly on an invalid script reply', async () => {
  const dir = scratch();
  const timeline = join(dir, 'timeline.jsonl');
  const stub = await startGeminiStub({ dir, timeline, script: () => ({ nonsense: true }) });
  const res = await post(stub, route(MAIN));
  assert.equal(res.status, 500);
  await res.text();
  await assert.rejects(stub.stop(), /script/);
  assert.equal(lines(timeline).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('markersIn reads systemInstruction and contents', () => {
  const body = {
    systemInstruction: { parts: [{ text: 'sys RELAY-PROBE-MARKER-aaa111 end' }] },
    contents: [
      { role: 'user', parts: [{ text: 'hello RELAY-PROBE-MARKER-bbb222' }] },
      { role: 'model', parts: [{ text: 'x' }, { functionCall: { name: 'f', args: {} } }] },
      { role: 'user', parts: [{ text: 'again RELAY-PROBE-MARKER-bbb222 and RELAY-PROBE-MARKER-ccc333' }] },
    ],
  };
  assert.deepEqual(markersIn(body), ['RELAY-PROBE-MARKER-aaa111', 'RELAY-PROBE-MARKER-bbb222', 'RELAY-PROBE-MARKER-ccc333']);
  assert.deepEqual(markersIn({ contents: [{ parts: [{ text: 'none' }] }] }), []);
  assert.deepEqual(markersIn({}), []);
});

test('markersIn takes the pattern to look for, and requestText is the text that reached the model, a tool result\'s output included', () => {
  // Break caught: agy 1.6.2 appends a PreInvocation system message to the tool result's output, so a reader of text parts alone calls it missing.
  // Break caught: the Stop probes' `relay addressed get <ID>` reasons are not RELAY-PROBE-MARKER tokens.
  const body = {
    systemInstruction: { parts: [{ text: 'relay addressed get 0123456789abcdef' }] },
    contents: [{ role: 'user', parts: [{ text: 'then relay addressed get fedcba9876543210' }, { functionResponse: { name: 'f', response: { output: 'ran\nrelay addressed get 1111111111111111' } } }, { functionResponse: { name: 'g', response: {} } }] }],
    tools: [{ functionDeclarations: [{ name: 'relay addressed get 2222222222222222' }] }],
  };
  assert.deepEqual(markersIn(body, /relay addressed get [0-9a-f]{16}/g), ['relay addressed get 0123456789abcdef', 'relay addressed get fedcba9876543210', 'relay addressed get 1111111111111111']);
  assert.throws(() => markersIn(body, /relay addressed get [0-9a-f]{16}/), /global/);
  assert.equal(requestText(body), 'relay addressed get 0123456789abcdef\nthen relay addressed get fedcba9876543210\nran\nrelay addressed get 1111111111111111');
});
