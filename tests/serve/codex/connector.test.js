import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {setTimeout as pause} from 'node:timers/promises';
import {cleanup} from '../../fixtures/cleanup.js';
import {serverFixture,until,line,waiting} from '../../fixtures/codex-server.js';
import {blue,owner,params} from '../../fixtures/codex-question.js';
import {answerMessage,deferMessage} from '../../fixtures/interaction.js';
import {toQuestion} from '../../../src/routes/codex.js';
import {connectRpc} from '../../../src/serve/codex/rpc.js';
const mod=await import('../../../src/serve/codex/connector.js').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e});
async function start(t,f){assert.equal(typeof mod.openCodexConnector,'function');const c=await mod.openCodexConnector(f.options);cleanup(t,()=>c.close());return c;}
test('waiting native thread admits one immutable question through real RPC and store',async t=>{
 const f=await serverFixture(t);await start(t,f);await until(()=>f.inbox.retained().length===1);
 const [e]=f.inbox.retained();assert.equal(e.state,'pending');assert.equal(e.question.body.native.callId,'["thread","turn","call"]');
 assert.equal(f.count('thread/resume'),1);assert.deepEqual(f.sent.find(m=>m.method==='thread/resume').params,{threadId:'thread',excludeTurns:true});
 assert.equal(f.count('turn/start'),0);assert.equal(f.logs.length,0);
});
test('raced join unsubscribes, emits only a code and never retries the waiting episode',async t=>{
 const f=await serverFixture(t,{replay:false});await start(t,f);await until(()=>f.logs.includes('CODEX_JOIN_RACED')&&f.count('thread/unsubscribe')===1);
 assert.equal(f.inbox.retained().length,0);assert.equal(f.count('thread/unsubscribe'),1);await pause(120);assert.equal(f.count('thread/resume'),1);
 assert.deepEqual(f.logs,['CODEX_JOIN_RACED']);
});
test('successive loaded lists can discover over a thousand threads on one connection', async t => {
 const f = await serverFixture(t);
 const stable = 'thread';
 const resumes = new Map();
 let generation = await f.options.identity();
 let nextBatch = 0;
 let connections = 0;
 let completedLists = 0;
 f.options.identity = async () => generation;
 f.options.connect = async ({ signal }) => {
  connections++;
  return {
   async call(method, { threadId, cursor }, beforeWrite) {
    if (signal.aborted) throw Error('interrupted');
    if (method === 'initialize') return {userAgent:'fixture/0.166.0 (test)',codexHome:f.home};
    if (method === 'thread/loaded/list') {
     if (!cursor) {
      const batch = nextBatch++;
      const ids = batch < 4 ? Array.from({length:251}, (_, i) => `thread-${batch}-${i}`) : [];
      f.rows.agents = Object.fromEntries([stable, ...ids].map(id => [id, {
       id: `codex:${id}`, harness: 'codex', sessionId: id, process: generation,
      }]));
     }
     const ids = Object.values(f.rows.agents).map(row => row.sessionId);
     const offset = Number(cursor ?? 0);
     const end = offset + 100;
     if (end >= ids.length) completedLists++;
     return {data:ids.slice(offset,end),nextCursor:end < ids.length ? String(end) : null};
    }
    if (method === 'thread/read') return {thread:{...f.metadata,id:threadId}};
    if (method === 'thread/resume') {
     (await beforeWrite())();
     resumes.set(threadId, (resumes.get(threadId) ?? 0) + 1);
     throw Error('thread ceased waiting during resume');
    }
    if (method === 'thread/unsubscribe') return {};
    throw Error(`unexpected RPC ${method}`);
   },
   async send() {},
   async close() {},
  };
 };
 const connector = await start(t, f);
 await until(() => completedLists >= 5 || f.logs.includes('CODEX_CONNECTION'));
 await connector.idle();
 assert.equal(resumes.size, 1005);
 assert.equal(connections, 1);
 assert.equal(resumes.get(stable), 1);
 assert.ok(!f.logs.includes('CODEX_CONNECTION'));

 generation = {...generation, pid: generation.pid + 1};
 await until(() => resumes.get(stable) === 2, 3000);
 assert.equal(connections, 2);
});
for(const [name,opts] of [['idle',{status:{type:'idle'}}],['title helper',{source:'thread_title',ephemeral:true}],['system helper',{source:'system',ephemeral:true}],['here',{presence:'here'}]])test(`${name} never joins or retains a question`,async t=>{
 const f=await serverFixture(t,opts);await start(t,f);await until(()=>f.count('thread/loaded/list')>1);assert.equal(f.count('thread/resume'),0);assert.equal(f.inbox.retained().length,0);
});
test('unselected auto-attach releases immediately and never persists its content',async t=>{
 const f=await serverFixture(t,{presence:'here'});await start(t,f);await until(()=>f.count('initialize'));
 f.push({method:'thread/started',params:{thread:{id:'foreign',preview:'PRIVATE AUTO CONTENT',ephemeral:false,status:waiting}}});
 await until(()=>f.sent.some(m=>m.method==='thread/unsubscribe'&&m.params.threadId==='foreign'));
 assert.equal(f.inbox.retained().length,0);assert.ok(!JSON.stringify(f.logs).includes('PRIVATE'));assert.equal(f.count('thread/resume'),0);
});
test('unknown process liveness cannot authorize a waiting join',async t=>{
 const f=await serverFixture(t);f.options.processOps.probe=()=>({status:'unknown'});await start(t,f);await until(()=>f.count('thread/loaded/list')>1);assert.equal(f.count('thread/resume'),0);
});
test('idle status releases an admitted subscription even while its registry row lives',async t=>{
 const f=await serverFixture(t);await start(t,f);await until(()=>f.inbox.retained().length===1);
 f.metadata.status={type:'idle'};f.push({method:'thread/status/changed',params:{threadId:'thread',status:{type:'idle'}}});
 await until(()=>f.count('thread/unsubscribe')===1);assert.equal(f.inbox.retained()[0].state,'pending');assert.equal(f.count('thread/resume'),1);
});
test('an unloaded thread can still resolve a receipt for a reattached owner without a saved rollout path', async t => {
 const f = await serverFixture(t);
 const question = toQuestion(params, {id:randomUUID(),now:Date.now(),agentId:'codex:thread',cwd:'/repo'});
 await f.inbox.codexAsk(question, owner);
 await f.inbox.answer(question.id, answerMessage(question, {values:{q1:{type:'choice',optionIds:['o1']}}}));
 const connector = await start(t, f);
 await until(() => f.sent.some(m => m.id === 91 && m.result));

 const handle = f.handler.handle;
 f.handler.handle = m => m.method === 'thread/loaded/list' ? {data:[],nextCursor:null} : handle(m);
 const scans = f.count('thread/loaded/list');
 await until(() => f.count('thread/loaded/list') > scans);
 await connector.idle();

 await f.append(line('response_item',{type:'function_call_output',call_id:'call',output:JSON.stringify(blue)}));
 f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
 await until(() => f.inbox.retained()[0].state === 'consumed');
 assert.equal(f.count('thread/resume'), 1);
 assert.deepEqual(f.inbox.retained()[0].observed, blue);
});
test('a reloaded thread can admit a new waiting episode after a released question on the same connection', async t => {
 const f = await serverFixture(t);
 const connector = await start(t, f);
 await until(() => f.inbox.retained().length === 1);
 const [first] = f.inbox.retained();
 await f.inbox.defer(first.id, deferMessage(first.question));
 await f.append(line('response_item',{type:'function_call_output',call_id:'call',output:JSON.stringify(blue)}));
 f.metadata.status = {type:'idle'};
 f.push({method:'thread/status/changed',params:{threadId:'thread',status:f.metadata.status}});
 f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
 await until(() => f.inbox.retained()[0].route.terminal && f.count('thread/unsubscribe') === 1);

 const handle = f.handler.handle;
 let loaded = false;
 let scannedUnloaded = false;
 let pendingIdleScan = true;
 f.handler.handle = m => {
  if (m.method === 'thread/loaded/list' && !loaded) {
   if (pendingIdleScan) {
    pendingIdleScan = false;
    return handle(m);
   }
   scannedUnloaded = true;
   return {data:[],nextCursor:null};
  }
  if (loaded && m.method === 'thread/resume') {
   f.push({id:92,method:'item/tool/requestUserInput',params:{...params,turnId:'new-turn',itemId:'new-call'}});
   return {thread:f.metadata,collaborationMode:{mode:'plan'}};
  }
  return handle(m);
 };
 await until(() => scannedUnloaded);
 await connector.idle();
 await f.append(line('response_item',{type:'function_call',call_id:'new-call',name:'request_user_input'}));
 f.metadata.status = waiting;
 loaded = true;
 await until(() => f.inbox.retained().length === 2);
 assert.equal(f.inbox.retained()[1].state, 'pending');
 assert.equal(f.count('initialize'), 1);
 assert.equal(f.count('thread/resume'), 2);
});
test('terminal during provenance wait still settles an exact pathless handed replay', async t => {
 const f = await serverFixture(t);
 await writeFile(f.path, '');
 const question = toQuestion(params, {id:randomUUID(),now:Date.now(),agentId:'codex:thread',cwd:'/repo'});
 await f.inbox.codexAsk(question, owner);
 await f.inbox.answer(question.id, answerMessage(question, {values:{q1:{type:'choice',optionIds:['o1']}}}));
 await f.inbox.codexHanded(question.id, owner);
 let resumed = false;
 f.options.provenanceMs = 1000;
 f.options.connect = async options => {
  const rpc = await connectRpc(options);
  const call = rpc.call.bind(rpc);
  rpc.call = async (method, ...args) => {
   const result = await call(method, ...args);
   if (method === 'thread/resume') resumed = true;
   return result;
  };
  return rpc;
 };
 await start(t, f);
 await until(() => resumed);
 f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
 await until(() => f.inbox.retained()[0].route.terminal);
 await f.append(line('response_item',{type:'function_call',call_id:'call',name:'request_user_input'})
  + line('response_item',{type:'function_call_output',call_id:'call',output:JSON.stringify(blue)}));
 await until(() => f.inbox.retained()[0].state === 'consumed');
 assert.equal(f.sent.some(m => m.id === 91 && m.result), false);
});
test('provenance waits for the earlier call write and expiry stays native',async t=>{
 const f=await serverFixture(t);await import('node:fs/promises').then(fs=>fs.writeFile(f.path,''));await start(t,f);
 await until(()=>f.count('thread/resume')===1);assert.equal(f.inbox.retained().length,0);
 await f.append(line('response_item',{type:'function_call',call_id:'call',name:'request_user_input'}));await until(()=>f.inbox.retained().length===1);
});
test('ineligible supersession revokes the old question without retaining secret content',async t=>{
 const f=await serverFixture(t);await start(t,f);await until(()=>f.inbox.retained().length===1);
 f.push({id:92,method:'item/tool/requestUserInput',params:{...params,itemId:'new',questions:[{...params.questions[0],isSecret:true,question:'PRIVATE SECRET'}]}});
 await until(()=>f.inbox.retained()[0].state==='withdrawn');assert.equal(f.inbox.retained().length,1);assert.ok(!JSON.stringify(f.inbox.retained()).includes('PRIVATE SECRET'));
});
test('provenance expiry never publishes or retries an unidentified request',async t=>{
 const f=await serverFixture(t);await import('node:fs/promises').then(fs=>fs.writeFile(f.path,''));f.options.provenanceMs=0;await start(t,f);
 await until(()=>f.count('thread/unsubscribe')===1);await pause(70);assert.equal(f.inbox.retained().length,0);assert.equal(f.count('thread/resume'),1);
});
test('incomplete loaded pages authorize no joins',async t=>{
 const f=await serverFixture(t),handle=f.handler.handle;f.handler.handle=m=>m.method==='thread/loaded/list'?{data:['thread'],nextCursor:'repeated'}:handle(m);
 await start(t,f);await until(()=>f.logs.length>0);assert.equal(f.count('thread/resume'),0);assert.equal(f.inbox.retained().length,0);
});
test('registry loss during metadata read prevents resume',async t=>{
 const f=await serverFixture(t),handle=f.handler.handle;f.handler.handle=async m=>{const r=await handle(m);if(m.method==='thread/read')delete f.rows.agents['codex:thread'];return r};
 await start(t,f);await until(()=>f.count('thread/loaded/list')>1);assert.equal(f.count('thread/resume'),0);
});
test('process death before the actual resume write prevents that frame',async t=>{
 const f=await serverFixture(t);f.options.connect=async opts=>{const rpc=await connectRpc(opts),call=rpc.call.bind(rpc);rpc.call=(method,params,before)=>{if(method==='thread/resume')f.options.processOps.probe=()=>({status:'dead'});return call(method,params,before)};return rpc};
 await start(t,f);await until(()=>f.logs.includes('CODEX_JOIN_RACED'));assert.equal(f.count('thread/resume'),0);assert.equal(f.inbox.retained().length,0);
});
test('late waiting status admits a thread that was initially idle',async t=>{
 const f=await serverFixture(t,{status:{type:'idle'}});await start(t,f);await until(()=>f.count('thread/loaded/list')>1);assert.equal(f.count('thread/resume'),0);
 f.metadata.status=waiting;f.push({method:'thread/status/changed',params:{threadId:'thread',status:waiting}});await until(()=>f.inbox.retained().length===1);assert.equal(f.count('thread/resume'),1);
});
test('helper exclusion does not exclude a non-ephemeral title-sourced thread',async t=>{
 const f=await serverFixture(t,{source:'thread_title',ephemeral:false});await start(t,f);await until(()=>f.inbox.retained().length===1);assert.equal(f.count('thread/resume'),1);
});
