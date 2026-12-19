import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tempState,tempPaths,writeSubscribers,localObservation,subscriberConfig } from '../fixtures/relay-state.js';
import { processMarker,noneMarked,reapMarked } from '../fixtures/survivors.js';
import { applyEvent } from '../../src/bus/transaction.js';
import { normalizeEvent } from '../../src/adapters/index.js';
const cli = new URL('../../bin/relay.js',import.meta.url);
const run=(p,args)=>spawnSync(process.execPath,[cli.pathname,...args],{encoding:'utf8',env:{PATH:process.env.PATH??'',HOME:p.stateDir,RELAY_STATE_DIR:p.stateDir,XDG_CONFIG_HOME:p.configHome??join(p.stateDir,'config')}});
test('absent snapshot CLI has exact JSON and creates no directory',async t=>{
  const base=await tempState(t),p={stateDir:join(base.stateDir,'absent')};const r=run(p,['list','--json']);
  assert.equal(r.status,0);assert.equal(r.stdout,'{"snapshot":null,"liveness":{}}\n');assert.equal(r.stderr,'');assert.deepEqual(await fs.readdir(base.stateDir),[]);
});
test('list errors are a single JSON envelope on stderr; unknown and null schemas are errors',async t=>{
  const p=await tempState(t);
  for(const [content,code] of [['{broken','CORRUPT_STATE'],['{"schema":1}','REGISTRY_SUPERSEDED'],['{"schema":3}','INVALID_SCHEMA'],['null','INVALID_SCHEMA']]) {
    await fs.writeFile(p.agentsPath,content,{mode:0o600});const r=run(p,['list','--json']);assert.equal(r.status,1);assert.equal(r.stdout,'');
    const error=JSON.parse(r.stderr).error;assert.equal(error.kind,'list_failed');assert.match(error.detail,new RegExp(`^${code}: `));
    assert.equal(r.stderr.trim().split('\n').length,1);
    if(code==='REGISTRY_SUPERSEDED')assert.match(error.detail,/relay reap --subscribers FILE.*absolute/);
    if(code==='CORRUPT_STATE')assert.equal(r.stderr,'{"error":{"kind":"list_failed","detail":"CORRUPT_STATE: cannot read registry JSON"}}\n');
  }
});
test('CLI listing retains dead unknown live, reap removes only dead',async t=>{
  const p=await tempPaths(t),opts=localObservation(p);
  await writeSubscribers(p,[]);
  const e=id=>normalizeEvent('codex','SessionStart',JSON.stringify({session_id:id,cwd:'/repo'}));
  await applyEvent(e('live'),opts);await applyEvent(e('unknown'),{...opts,resolveSessionPid:()=>null});const result=await applyEvent(e('dead'),{...opts,resolveSessionPid:()=>process.ppid});
  const h=result.snapshot.agents['codex:dead'].process;h.start=String(BigInt(h.start)+1n);await fs.writeFile(p.agentsPath,JSON.stringify(result.snapshot));
  const before=await fs.readFile(p.agentsPath,'utf8'),listed=run(p,['list','--json']);assert.equal(listed.status,0);
  assert.deepEqual(Object.values(JSON.parse(listed.stdout).liveness).map(v=>v.status),['alive','unknown','dead']);assert.equal(await fs.readFile(p.agentsPath,'utf8'),before);
  const reaped=run(p,['reap','--subscribers',p.subscribersPath]);assert.equal(reaped.status,0);assert.equal(reaped.stdout,'Reaped 1 agent(s).\n');assert.match(reaped.stderr,/PROCESS_UNAVAILABLE/);
  const again=run(p,['reap','--subscribers',p.subscribersPath]);assert.equal(again.stdout,'Reaped 0 agent(s).\n');
});
test('usage: help, list [--json], reap [--outer-ms N] --subscribers FILE, hook --harness NAME [--outer-ms N] --subscribers FILE EVENT', async t => {
  const p=await tempState(t);assert.equal(run(p,['--help']).status,0);assert.match(run(p,['--help']).stdout,/^Usage: relay /);
  // `list` and `--help` mixed with garbage now succeed (mode/help are recognized anywhere); no longer usage errors.
  assert.equal(run(p,['list']).status,0);assert.equal(run(p,['--help','extra']).status,0);
  for(const args of [[],['list','--json','extra'],['reap','extra'],['reap','--outer-ms'],['reap','--outer-ms','abc'],['unknown'],
    ['hook'],['hook','PreToolUse'],['hook','--harness','claude-code'],['hook','PreToolUse','--harness','codex'],['hook','--harness','codex','PreToolUse','--outer-ms','1000'],['hook','--harness','codex','--unknown'],['hook','--harness','claude-code','PreToolUse','extra'],['hook','--harness','claude-code','--outer-ms','abc','PreToolUse'],
    ['hook','--harness','codex','--subscribers','relative.json','PreToolUse'],['hook','--harness','codex','--subscribers','PreToolUse'],['hook','--harness','codex','--subscribers','/a.json','--outer-ms','1000','PreToolUse'],['hook','--harness','codex','--subscribers','/a.json','--subscribers','/b.json','PreToolUse'],['hook','--harness','codex','PreToolUse','--subscribers','/a.json'],['install']]) {
    const r=run(p,args);assert.equal(r.status,2,args.join(' '));assert.match(r.stderr,/^relay: /,args.join(' '));assert.equal(r.stdout,'',args.join(' '));
  }
  // A well-formed hook invocation whose budget is too small to survive fails inside dispatchHook's own
  // protocol, not at CLI parse time: it keeps its historical exit code and "CODE: message" text.
  // An unplannable budget is infrastructure, so a tool call fails closed with a native refusal.
  const tooShort=run(p,['hook','--harness','claude-code','--outer-ms','100','--subscribers','/file','PreToolUse']);
  assert.equal(tooShort.status,2);assert.match(tooShort.stdout,/relay refused: USAGE: outer timeout must be/);
});
const fixture=new URL('../fixtures/subscriber.js',import.meta.url).pathname;
const hookRun=(p,args,input,opts={})=>spawnSync(process.execPath,[cli.pathname,'hook',...args],{encoding:'utf8',input,env:{PATH:process.env.PATH,HOME:p.configHome,RELAY_STATE_DIR:p.stateDir,XDG_CONFIG_HOME:p.configHome},...opts});
async function configure(p,subscribers){const dir=join(p.configHome,'relay');await fs.mkdir(dir,{recursive:true,mode:0o700});await fs.writeFile(join(dir,'subscribers.json'),JSON.stringify(subscriberConfig(subscribers)),{mode:0o600});}
// State and config live beside each other under the temp root; relay creates the 0700 state directory itself.
const layout=(base)=>({stateDir:join(base.stateDir,'state'),configHome:join(base.stateDir,'config'),subscribersPath:join(base.stateDir,'config','relay','subscribers.json')});
const body=JSON.stringify({session_id:'sess',cwd:process.cwd(),tool_name:'Bash',tool_input:{command:'ls'}});
test('hook denial through the real CLI is JSON on stdout, reason on stderr, exit 2',async t=>{
  const base=await tempState(t),p=layout(base);
  await configure(p,[{name:'g',role:'guard',kinds:['before-tool'],harnesses:['claude-code','codex'],argv:['node',fixture,'deny'],timeoutMs:2000}]);
  const r=hookRun(p,['--harness','codex','--subscribers',p.subscribersPath,'PreToolUse'],body);
  assert.equal(r.status,2);assert.equal(r.stdout,'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"denied by fixture"}}\n');assert.equal(r.stderr.split('\n')[0],'denied by fixture');
  // Identity comes from a live codex terminal ancestor; outside one the publication only reports it.
  const ok=hookRun(p,['--harness','codex','--subscribers',p.subscribersPath,'UserPromptSubmit'],JSON.stringify({session_id:'sess',cwd:process.cwd()}));assert.deepEqual([ok.status,ok.stdout],[0,'']);
  assert.match(ok.stderr,/^(PROCESS_UNAVAILABLE: agent process identity unavailable \(codex:sess\)\n)?$/);
  const reap=run(p,['reap','--subscribers',p.subscribersPath]);assert.equal(reap.status,0);assert.equal(reap.stdout,'Reaped 0 agent(s).\n');
});
test('an installed entry keeps its guard when the hook environment loses the config base', async t => {
  const base=await tempState(t),p=layout(base);
  await configure(p,[{name:'g',role:'guard',kinds:['before-tool'],harnesses:['claude-code','codex'],argv:['node',fixture,'deny'],timeoutMs:2000}]);
  const file=join(p.configHome,'relay','subscribers.json');
  // The regression the Codex probe missed: a login shell rewrote XDG_CONFIG_HOME before relay ran.
  for(const configHome of [join(base.stateDir,'elsewhere'),'relative']) {
    const r=hookRun({...p,configHome},['--harness','codex','--subscribers',file,'PreToolUse'],body);
    assert.equal(r.status,2,configHome);assert.match(r.stdout,/"permissionDecision":"deny","permissionDecisionReason":"denied by fixture"/);assert.equal(r.stderr.split('\n')[0],'denied by fixture');
  }
  // Missing pins cannot silently disable policy.
  const lost=hookRun({...p,configHome:join(base.stateDir,'elsewhere')},['--harness','codex','PreToolUse'],body);
  assert.equal(lost.status,2);assert.match(lost.stderr,/subscribers/);assert.equal(lost.stdout,'');
  // The flag names a file that must exist.
  const missing=hookRun(p,['--harness','codex','--subscribers',join(base.stateDir,'none.json'),'PreToolUse'],body);
  assert.equal(missing.status,2);assert.match(missing.stdout,/INVALID_CONFIG: subscriber config .* does not exist/);
});
test('survival limitation: the internal deadline refuses; an outer kill, missing node or startup error cannot',async t=>{
  const base=await tempState(t),p=layout(base),marker=processMarker();
  const env={PATH:process.env.PATH??'',HOME:base.stateDir,RELAY_STATE_DIR:p.stateDir,XDG_CONFIG_HOME:p.configHome};
  t.after(()=>reapMarked(marker));
  await configure(p,[{name:'g',role:'guard',kinds:['before-tool'],harnesses:['claude-code'],argv:['node',fixture,'hang',marker],timeoutMs:80}]);
  // 5000 ms admits this one 80 ms subscriber with its supervisor and cleanup reserves.
  const started=performance.now(),r=hookRun(p,['--harness','claude-code','--outer-ms','5000','--subscribers',p.subscribersPath,'PreToolUse'],body,{env});
  assert.equal(r.status,2);assert.match(r.stdout,/relay refused: GUARD_FAILED: guard g timeout/);assert.ok(performance.now()-started<5000,'refused inside the outer timeout');
  await noneMarked(marker); // relay's own deadline kills the guard
  // The harness's own timeout discards everything relay would have said: keep the guard's internal
  // timeout well past the outer kill so fast startup cannot finish and exit 2 before SIGKILL lands.
  await configure(p,[{name:'g',role:'guard',kinds:['before-tool'],harnesses:['claude-code'],argv:['node',fixture,'hang',marker],timeoutMs:10000}]);
  const killed=hookRun(p,['--harness','claude-code','--subscribers',p.subscribersPath,'PreToolUse'],body,{env,timeout:200,killSignal:'SIGKILL'});
  assert.equal(killed.signal,'SIGKILL');assert.equal(killed.stdout,'');
  await noneMarked(marker); // supervisor containment stops any guard started before SIGKILL
  // A missing runtime fails before relay exists; the harness sees a spawn error, not a refusal.
  const missing=spawnSync('/nonexistent/node',[cli.pathname,'hook','--harness','claude-code','--subscribers',p.subscribersPath,'PreToolUse'],{encoding:'utf8',input:body,env});
  assert.equal(missing.error.code,'ENOENT');assert.ok(!missing.stdout);
  // A startup usage error exits 2 with no native refusal.
  const usage=hookRun(p,['--harness','claude-code','--outer-ms','x','--subscribers',p.subscribersPath,'PreToolUse'],body,{env});assert.equal(usage.status,2);assert.equal(usage.stdout,'');
});
test('the CLI returns inside the outer timeout while another writer holds the lock',async t=>{
  const base=await tempState(t),p=layout(base);
  await configure(p,[]);
  // Hold the registry lock from this process so publication waits until its bound.
  const {withLock}=await import('../../src/bus/lock.js');const {paths}=await import('../../src/bus/paths.js');
  const lockPath=paths({RELAY_STATE_DIR:p.stateDir}).lockPath;let release;const held=new Promise(r=>{release=r;});
  const holder=withLock(lockPath,async()=>{await held;},{deadline:performance.now()+20000});await new Promise(r=>setTimeout(r,100));
  const started=performance.now(),r=hookRun(p,['--harness','codex','--outer-ms','1000','--subscribers',p.subscribersPath,'PreToolUse'],body,{timeout:5000});
  release();await holder;
  assert.equal(r.status,1);assert.equal(r.stdout,'');assert.match(r.stderr,/registry: (LOCK_TIMEOUT|DEADLINE_EXCEEDED)/);assert.ok(performance.now()-started<1000,'exited inside the outer timeout');
});
import { main } from '../../bin/relay.js';
test('post-publication cleanup failure exits nonzero and states publication completed',async()=>{
  let out='',err='';const code=await main(['reap','--subscribers','/private/file'],{stdout:{write:(s,cb)=>{out+=s;cb?.();}},stderr:{write:(s,cb)=>{err+=s;cb?.();}},reap:async()=>({result:{reaped:['codex:dead'],changed:true,diagnostics:[{code:'LOCK_CLEANUP_FAILED',message:'publication completed; lock cleanup failed'}]},diagnostics:[]})});
  assert.equal(code,1);assert.equal(out,'Reaped 1 agent(s).\n');assert.match(err,/publication completed/);assert.equal(err.includes('rolled back'),false);
});
test('relay reap supersedes a schema-1 registry and names each dropped agent on stderr',async t=>{
  const p=await tempPaths(t);
  await writeSubscribers(p,[]);
  await fs.mkdir(p.stateDir,{mode:0o700});
  await fs.writeFile(p.agentsPath,JSON.stringify({schema:1,generation:'12345678-1234-4234-8234-123456789abc',revision:3,agents:{'codex:old':{}}}),{mode:0o600});
  const r=run(p,['reap','--subscribers',p.subscribersPath]);assert.equal(r.status,0);assert.equal(r.stdout,'Reaped 0 agent(s).\n');
  assert.match(r.stderr,/^REGISTRY_SUPERSEDED: dropped codex:old from a superseded schema-1 registry$/m);
  const listed=run(p,['list','--json']);assert.equal(listed.status,0);assert.equal(JSON.parse(listed.stdout).snapshot.schema,2);
});

const agyEnv=(p)=>({PATH:process.env.PATH??'',HOME:p.stateDir,RELAY_STATE_DIR:p.stateDir,XDG_STATE_HOME:join(p.stateDir,'xdg-state'),XDG_CONFIG_HOME:p.configHome});
test('hook accepts agy',async t=>{
  const base=await tempState(t),p=layout(base);
  await configure(p,[]);
  const input=JSON.stringify({...JSON.parse(await fs.readFile(new URL('../fixtures/agy/SessionStart.json',import.meta.url),'utf8')),workspacePaths:[process.cwd()]});
  // The registry row needs an ancestor process named agy, so the hook runs under a symlink of sh with that name.
  const agy=join(base.stateDir,'agy'),inputPath=join(base.stateDir,'agy-input.json'),outPath=join(base.stateDir,'agy-out'),errPath=join(base.stateDir,'agy-err');
  await fs.symlink('/bin/sh',agy);await fs.writeFile(inputPath,input);
  const outer=spawnSync(agy,['-c','"$NODE" "$CLI" hook --harness agy --subscribers "$FILE" SessionStart <"$IN" >"$OUT" 2>"$ERR"; exit $?'],{encoding:'utf8',env:{...agyEnv(p),FILE:p.subscribersPath,NODE:process.execPath,CLI:cli.pathname,IN:inputPath,OUT:outPath,ERR:errPath}});
  assert.deepEqual([outer.status,await fs.readFile(outPath,'utf8'),await fs.readFile(errPath,'utf8')],[0,'',''],outer.stderr);
  const listed=spawnSync(process.execPath,[cli.pathname,'list','--json'],{encoding:'utf8',env:agyEnv(p)});
  assert.equal(listed.status,0,listed.stderr);
  assert.ok(Object.hasOwn(JSON.parse(listed.stdout).snapshot.agents,'agy:b1b18d52-5ec4-4e3f-8f03-a900db97de5e'),listed.stdout);
});
test('install and ask refuse agy',async t=>{
  const base=await tempState(t),p=layout(base);
  const env=agyEnv(p);
  for(const args of [['install','--harness','agy','--subscribers',join(p.configHome,'relay','subscribers.json')],['ask','--harness','agy','PreToolUse']]){
    const r=spawnSync(process.execPath,[cli.pathname,...args],{encoding:'utf8',input:'{}',env});
    assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/claude-code/);assert.match(r.stderr,/codex/);
  }
});

test('list text names each row\'s scope, and a worker\'s root',async()=>{
  const row=(id,scope,extra={})=>({id,harness:'codex',scope,state:'working',...extra});
  const snapshot={agents:{'codex:r1':row('codex:r1','session'),'codex:w1':row('codex:w1','worker',{root:'codex:r1'})}};
  let out='';const code=await main(['list','--pretty'],{stdout:{write:(s,cb)=>{out+=s;cb?.();}},stderr:{write:(s,cb)=>cb?.()},list:async()=>({snapshot,liveness:{}})});
  assert.equal(code,0);assert.equal(out,'codex:r1 codex working session\ncodex:w1 codex working worker  root=codex:r1\n');
});
test("registry reads align variable ids and reflow at narrow widths", async () => {
  const agents = {
    short: {id: "codex:r", harness: "codex", state: "working", scope: "session"},
    long: {id: "agy:a-long-session", harness: "agy", state: "working", scope: "session"},
  };
  const render = async (columns) => {
    let output = "";
    const code = await main(["list", "--pretty"], {
      stdout: {columns, write: (text, cb) => { output += text; cb?.(); }},
      stderr: {write: (_text, cb) => cb?.()},
      list: async () => ({snapshot: {agents}, liveness: {}}),
    });
    assert.equal(code, 0);
    return output;
  };
  const wide = (await render(100)).trimEnd().split("\n");
  assert.equal(wide[0].indexOf("working"), wide[1].indexOf("working"));
  const narrow = (await render(28)).trimEnd().split("\n");
  assert.ok(narrow.every(line => line.length <= 28), narrow.join("\n"));
  assert.ok(narrow.includes("agy:a-long-session"));
  assert.match(narrow.join("\n"), /harness: agy/);
});

test('the shipped palette matches the HQ source and needs no presentation dependency', async t => {
  const fixture = await tempState(t);
  const manifest = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(manifest.dependencies), ['jsonc-parser']);
  const source = new URL('../../vendor/hq/palette.toml', import.meta.url);
  const projection = spawnSync('python3', ['-c', [
    'import json, sys, tomllib',
    'with open(sys.argv[1], "rb") as source:',
    '    palette = tomllib.load(source)',
    'harnesses = {key: {field: row[field] for field in ("aliases", "rgb", "xterm")}',
    '             for key, row in palette["harness"].items()}',
    'print(json.dumps({"version": palette["version"], "harness": harnesses}))',
  ].join('\n'), source.pathname], {
    encoding: 'utf8', env: {PATH: process.env.PATH ?? '', HOME: fixture.stateDir},
  });
  assert.equal(projection.status, 0, projection.stderr);
  const shipped = JSON.parse(await fs.readFile(new URL('../../src/cli/palette.json', import.meta.url), 'utf8'));
  assert.deepEqual(shipped, JSON.parse(projection.stdout));
});

test('a hook started from a deleted working directory still refuses rather than failing open', async t => {
  const base=await tempState(t),p=layout(base),gone=join(base.stateDir,'gone');
  await fs.mkdir(gone);
  await configure(p,[{name:'g',role:'guard',kinds:['before-tool'],harnesses:['claude-code'],argv:['node',fixture,'allow'],timeoutMs:2000}]);
  // The shell enters the directory, removes it, then execs relay, so relay's own cwd no longer exists.
  const env={PATH:process.env.PATH,HOME:base.stateDir,RELAY_STATE_DIR:p.stateDir,XDG_CONFIG_HOME:p.configHome};
  const r=spawnSync('/bin/sh',['-c','cd "$1" && rmdir "$1" && exec "$2" "$3" hook --harness claude-code --subscribers "$4" PreToolUse','sh',gone,process.execPath,cli.pathname,p.subscribersPath],{encoding:'utf8',input:body,env});
  assert.equal(r.status,2,r.stdout+r.stderr);
  assert.match(r.stdout,/"permissionDecision":"deny","permissionDecisionReason":"relay refused: /);
});

test('list uses the injected output mode and reads the injected registry', async (t) => {
  const p = await tempState(t);
  await fs.writeFile(p.agentsPath, '{broken', { mode: 0o600 });
  let out = '', err = '';
  const code = await main(['list'], {
    env: { HOME: p.stateDir, RELAY_STATE_DIR: p.stateDir, RELAY_FORMAT: 'json' },
    stdout: { write: (text, done) => { out += text; done(); } },
    stderr: { write: (text, done) => { err += text; done(); } },
  });
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(JSON.parse(err).error.detail, /^CORRUPT_STATE:/);
});

test('bad subscriber arguments stop before hook or reap', async () => {
  for (const tail of [[], ['--subscribers'], ['--subscribers','relative'], ['--subscribers','/a\0b'],
    ['--subscribers','/a','--subscribers','/b'], ['--subscribers','/a','--outer-ms','1000'],
    ['--outer-ms','30000'], ['--subscribers','/a','extra']]) {
    for (const args of [['reap',...tail], ['hook','--harness','codex',...tail,'PreToolUse']]) {
      let err = '', calls = 0;
      const unexpected = () => { calls++; throw Error('entered dispatch'); };
      const code = await main(args, {hook:unexpected, reap:unexpected, env:{},
        stdout:{write:assert.fail}, stderr:{write:(text,done)=>{err+=text;done();}}});
      assert.deepEqual([calls,code], [0,2], JSON.stringify(args));
      assert.match(err,/^relay: /);
    }
  }
});

test('invalid named files refuse the hook and fail reap before registry work', async t => {
  const p = layout(await tempState(t));
  const file = p.subscribersPath;
  const denied = (candidate) => {
    const hook = hookRun(p,['--harness','codex','--subscribers',candidate,'PreToolUse'],body);
    assert.equal(hook.status,2,hook.stderr);
    assert.match(hook.stdout,/INVALID_CONFIG/);
    const result = run(p,['reap','--outer-ms','30000','--subscribers',candidate]);
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/INVALID_CONFIG/);
  };
  denied(file);
  await configure(p,[]);
  await fs.symlink(file,file+'.link');
  denied(file+'.link');
  await fs.symlink(join(p.configHome,'relay'),p.configHome+'.link');
  for (const separator of ['/', '//', '/./']) denied(p.configHome + '.link' + separator + 'subscribers.json');
  denied(join(p.configHome,'relay'));
  await fs.chmod(file,0o644); denied(file);
  await fs.chmod(file,0o600);
  await fs.chmod(join(p.configHome,'relay'),0o755); denied(file);
  await fs.chmod(join(p.configHome,'relay'),0o700);
  for (const text of ['{','{"schema":2,"subscribers":[]}']) {
    await fs.writeFile(file,text); denied(file);
  }
  await assert.rejects(fs.stat(join(p.stateDir,'agents.json')), {code:'ENOENT'});
});
