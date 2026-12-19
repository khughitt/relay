// Run as a standalone pi-shaped host in the disposable consumer of the packed release.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeHookEvent } from 'relay';

const root = process.cwd();
const entry = join(root, 'node_modules/relay/bin/relay.js');
const guide = readFileSync(join(root, 'node_modules/relay/docs/adapters.md'), 'utf8');
const example = guide.split('<!-- pi-wrapper -->\n```js\n')[1].split('\n```')[0];
const state = process.env.RELAY_STATE_DIR;
const received = join(root, 'received');
const trace = join(root, 'trace');
const marker = join(root, 'wrong choice');
const log = join(state, 'pi-extension.log');
const lines = file => existsSync(file) ? readFileSync(file,'utf8').trim().split('\n') : [];
const dir = path => { mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };
const write = (file, data, mode = 0o600) => { writeFileSync(file, data, { mode }); return file; };
const observer = write(join(root, 'record.cjs'),
  "const fs = require('node:fs'); fs.appendFileSync(process.argv[2], JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8'))) + '\\n');");
const config = dest => JSON.stringify({ schema: 3, searchPath: [dirname(process.execPath)], subscribers: [
  { name: 'named', role: 'observer', registry: 'snapshot', kinds: ['session-start','reconcile'],
    argv: ['node', observer, dest], timeoutMs: 550 },
] });
const empty = '{"schema":3,"searchPath":[],"subscribers":[]}';
function policy(data) {
  const digest = createHash('sha256').update(data).digest('hex');
  return write(join(dir(join(root, 'policy files', digest)), 'subscribers.json'), data);
}
const chosen = policy(config(received)), none = policy(empty);
const decoys = dir(join(root, 'decoy tools'));
for (const name of ['node','relay']) write(join(decoys,name), '#!/bin/sh\necho wrong >> "' + marker + '"\nexit 1\n', 0o700);
const minimal = dir(join(root, 'no node'));
// Registry identity still needs git on PATH. Give it no interpreter candidates.
const git = process.env.PATH.split(delimiter).map(base => join(base,'git')).find(existsSync);
for (const path of [minimal, decoys]) symlinkSync(git, join(path,'git'));
const preload = write(join(root,'probe.mjs'), `
  import { appendFileSync } from 'node:fs';
  if (process.argv[2] === 'hook') appendFileSync(${JSON.stringify(trace)}, JSON.stringify([process.execPath,...process.argv.slice(1)])+'\\n');
`);
process.title = 'pi';
process.env.NODE_OPTIONS = '--import=' + pathToFileURL(preload).href;
let next = 0;
async function start(file, node = process.execPath) {
  const wrapper = write(join(root,'wrapper-' + ++next + '.mjs'), example
    .replace("'/usr/bin/node'", JSON.stringify(node))
    .replace("'/etc/relay/DIGEST/subscribers.json'", JSON.stringify(file)));
  const extension = (await import(pathToFileURL(wrapper))).default;
  const handlers = new Map();
  assert.equal(extension({ on: (name, fn) => handlers.set(name, fn) }), undefined);
  const id = 'session-' + next;
  const ctx = { cwd: root, sessionManager: { getSessionId: () => id } };
  handlers.get('session_start')({ reason: 'startup' }, ctx);
  await handlers.get('session_shutdown')({ reason: 'reload' }, ctx);
  return id;
}
const env = () => ({ HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  PATH: process.env.PATH, RELAY_STATE_DIR: state, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
for (const [home, base, path] of [['a','x',decoys], ['b','x',decoys], ['b','y',minimal]]) {
  process.env.HOME = dir(join(root, home));
  process.env.XDG_CONFIG_HOME = dir(join(root, base));
  process.env.PATH = path;
  for (const parent of [join(process.env.HOME,'.config'), process.env.XDG_CONFIG_HOME]) {
    write(join(dir(join(parent,'relay')), 'subscribers.json'), config(marker));
  }
  for (const file of [chosen, none]) {
    const count = lines(received).length;
    const id = await start(file);
    assert.equal(existsSync(marker), false, 'decoy executed');
    assert.deepEqual(lines(log), []);
    assert.deepEqual(JSON.parse(lines(trace).at(-1)), [process.execPath,entry,'hook','--harness','pi','--subscribers',file,'session_start']);
    const snapshot = JSON.parse(readFileSync(join(state,'agents.json'),'utf8'));
    assert.equal(snapshot.agents['pi:' + id].process.pid, process.pid);
    const registry = {status:'ready', generation:snapshot.generation, revision:snapshot.revision};
    const result = execFileSync(process.execPath, [entry,'--json','reap','--subscribers',file], { env:env(), encoding:'utf8' });
    assert.deepEqual(JSON.parse(result), {reaped:0});
    const event = normalizeHookEvent('pi','session_start', JSON.stringify({session_id:id,cwd:root}), {invokingCwd:root});
    assert.deepEqual(lines(received).slice(count).map(line=>JSON.parse(line)), file === none ? [] : [
      {schema:2,type:'event',subscriber:'named',event:{...event,private:{}},registry},
      {schema:2,type:'reconcile',subscriber:'named',registry,reaped:[]},
    ]);
    assert.equal(existsSync(marker),false);
  }
}
await start(chosen,join(root,'missing node'));
await start(join(root,'missing file'));
assert.equal(lines(log).length,2);
for (const line of lines(log)) assert.match(line,/pi session_start PROCESS_UNAVAILABLE$/);
assert.equal(lines(trace).length,7);
assert.equal(existsSync(marker),false);
for (const args of [['hook','session_start'], ['install','--target',join(root,'settings')]]) {
  const [command,...rest] = args;
  const result = spawnSync(process.execPath,[entry,command,'--harness','opencode','--subscribers',chosen,...rest],{env:env(),encoding:'utf8'});
  assert.equal(result.status,2,result.stderr);
  assert.match(result.stderr,/--harness/);
}
