import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import plugin, { createAutopilot, inspectEpic, makeBd, filterGoalTools, goalToolIDs } from "./beads-autopilot.js";
import { mkdtemp, mkdir, rm, writeFile, readFile, chmod, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const epic = id => ({id,issue_type:"epic",status:"open",title:id});
const task = (id, status="open", extra={}) => ({id,issue_type:"task",status,title:id,priority:2,...extra});
const E = "proj-epic", A = "proj-a", B = "proj-b", S = "ses-main", N = "proj-nested";
function fixture({maxAttempts=3,maxTurns=100,waitTimeoutMs=3600000,verifyNoGoal,stored=null,items=[task(A),task(B)],ready=null,nested={}}={}) {
  const map = new Map([[E,epic(E)],...[...items,...Object.values(nested).flat()].map(x=>[x.id,x])]);
  const children = new Map([[E,items.map(x=>x.id)],...Object.entries(nested).map(([id,list])=>[id,list.map(x=>x.id)])]);
  const sent=[], claims=[], errors=[];
  let saved=stored;
  const bd = {
    async get(id) {const i=map.get(id);if (!i) throw Error("not found");return {...i};},
    async children(id) {return (children.get(id)||[]).map(id=>({...map.get(id)}));},
    async ready() {return (ready || [...map.keys()]).map(id=>map.get(id)||task(id)).filter(i=>i.status==="open"&&!i.assignee).map(i=>({...i}));},
    async claim(id) {const i=map.get(id);if (i.status!=="open"||i.assignee) throw Error("claim refused");claims.push(id);i.status="in_progress";i.assignee="agent";},
  };
  const storage = {async get(){return saved},async set(_,v){saved=structuredClone(v)}};
  const session = {
    async get({sessionID}) {return {id:sessionID,location:{directory:process.cwd()},...(sessionID==="child"?{parentID:S}:{})};},
    async wait(){},
    async synthetic(msg){sent.push(msg);const id="msg-"+sent.length;
      if(msg.resume!==false) p.onEvent({type:"session.inbox.delivered",id:"del-"+id,data:{sessionID:msg.sessionID,inboxID:id}});
      return {id};},
  };
  const p = createAutopilot({bd,storage,session,directory:process.cwd(),maxAttempts,maxTurns,waitTimeoutMs,verifyNoGoal,log:{error:e=>errors.push(e)}});
  let seq=0;
  const done = (id=S,eventID="evt-"+(++seq)) => p.onEvent({type:"session.execution.succeeded",id:eventID,data:{sessionID:id}});
  return {p,bd,storage,session,sent,claims,map,done,errors,saved:()=>saved,run:()=>sent.filter(x=>x.resume!==false)};
}
async function until(fn){for(let i=0;i<100;i++){if(fn())return;await sleep(5);}assert.fail("timed out")}
async function start(f,current=null){await f.p.init();await f.p.start(S,E,current);await until(()=>f.run().length||f.p.snapshot().phase!=="running");}

test("scope: only ready descendants, deterministic priority, excludes other epic/root and assigned",async()=>{
  const f=fixture({items:[task(A,"open",{priority:4}),epic(N),task("assigned","open",{assignee:"other"})],
    nested:{[N]:[task(B,"open",{priority:1})]},ready:[E,N,A,B,"outside","assigned"]});
  const v=await inspectEpic(f.bd,E);
  assert.deepEqual(v.ready.map(i=>i.id),[B,A]);
  f.p.dispose();
});
test("start, close, next, finish in same session; duplicate & other session events ignored",async()=>{
  const f=fixture();try{
    await start(f);
    assert.deepEqual(f.claims,[A]);assert.equal(f.run()[0].sessionID,S);
    assert.match(f.run()[0].text,/proj-a/);assert.doesNotMatch(f.run()[0].text,/proj-b/);
    f.map.get(A).status="closed"; f.done("another","other");await sleep(15);assert.equal(f.run().length,1);
    f.done(S,"same");f.done(S,"same");await until(()=>f.run().length===2);
    assert.deepEqual(f.claims,[A,B]);f.map.get(B).status="closed";
    f.done();await until(()=>f.p.snapshot().phase==="completed");assert.equal(f.run().length,2);
  }finally{f.p.dispose()}
});
test("same task receives bounded retries and is not reclaimed",async()=>{
  const f=fixture({maxAttempts:2});try{
    await start(f);f.done();await until(()=>f.run().length===2);f.done();
    await until(()=>f.p.snapshot().phase==="paused");assert.deepEqual(f.claims,[A]);assert.equal(f.run().length,2);
  }finally{f.p.dispose()}
});
test("blocked task, no ready task, and empty epic do not report completion",async()=>{
  for(const f of [fixture({items:[task(A,"blocked")]}),fixture({items:[]})]){
    try{await start(f);assert.equal(f.p.snapshot().phase,"paused");assert.equal(f.run().length,0)}finally{f.p.dispose()}
  }
});
test("explicit in-progress task is not stolen or re-claimed; reassignment pauses",async()=>{
  const f=fixture({items:[task(A,"in_progress",{assignee:"someone"}),task(B)]});try{
    await start(f,A);assert.equal(f.claims.length,0);f.map.get(A).assignee="different";
    f.done();await until(()=>f.p.snapshot().phase==="paused");assert.equal(f.run().length,1);
  }finally{f.p.dispose()}
});
test("CLI error fails closed, not completed",async()=>{
  const f=fixture();try{
    await start(f);f.bd.ready=async()=>{throw Error("database down")};f.done();
    await until(()=>f.p.snapshot().phase==="paused");
    assert.match(f.p.snapshot().reason,/database down/);assert.equal(f.run().length,1);
  }finally{f.p.dispose()}
});
test("manual prompt, stop, and interruption terminate continuation",async()=>{
  for(const mode of ["manual","stop","interrupt"]){
    const f=fixture();try{
      await start(f);
      if(mode==="manual") await f.p.manualPrompt(S);
      if(mode==="stop") await f.p.commandPause(S,true);
      if(mode==="interrupt") f.p.onEvent({type:"session.execution.interrupted",data:{sessionID:S}});
      f.done();await sleep(20);
      assert.equal(f.run().length,1);assert.equal(f.p.snapshot().phase,mode==="stop"?"stopped":"paused");
    }finally{f.p.dispose()}
  }
});
test("paused during slow query never sends a follow-up",async()=>{
  const f=fixture();try{
    await start(f);
    let release,entered=false; const old=f.bd.ready;
    f.bd.ready=async(...args)=>{entered=true;await new Promise(r=>release=r);return old(...args)};
    f.done();await until(()=>entered);await f.p.commandPause(S);release();await sleep(20);
    assert.equal(f.run().length,1);
  }finally{f.p.dispose()}
});
test("restored run is paused until explicit resume; resume preserves task",async()=>{
  const f=fixture({items:[task(A,"in_progress",{assignee:"agent"}),task(B)],stored:{
    sessionID:S,epicID:E,current:A,currentAssignee:"agent",phase:"running",turns:1,attempts:1
  }});try{
    await f.p.init();f.done();await sleep(20);assert.equal(f.run().length,0);assert.equal(f.saved().phase,"paused");
    await f.p.resume(S);await until(()=>f.run().length===1);assert.equal(f.claims.length,0);assert.match(f.run()[0].text,/proj-a/);
  }finally{f.p.dispose()}
});
test("reject non-root sessions, cross-epic current tasks, and concurrent runs",async()=>{
  const f=fixture();try{
    await f.p.init();await assert.rejects(f.p.start("child",E),/root session/);
    await assert.rejects(f.p.start(S,E,"outside"),/in-progress child/);
    await f.p.start(S,E);await assert.rejects(f.p.start("other",E),/already running/);
  }finally{f.p.dispose()}
});
test("turn budget stops independent of task changes",async()=>{
  const f=fixture({maxTurns:1});try{
    await start(f);f.map.get(A).status="closed";f.done();
    await until(()=>f.p.snapshot().phase==="paused");assert.match(f.p.snapshot().reason,/Turn limit/);assert.equal(f.run().length,1);
  }finally{f.p.dispose()}
});
test("while active mutations restricted to current issue and owner",async()=>{
  const f=fixture();try{
    await start(f);assert.equal(f.p.assertMutable(A,S),A);
    assert.throws(()=>f.p.assertMutable(B,S),/current task/);
    assert.throws(()=>f.p.assertMutable(A,"other"),/current task/);
    assert.throws(()=>f.p.assertPlanning(S,null),/only new tasks/);
  }finally{f.p.dispose()}
});
test("completion arriving during dispatch is not lost",async()=>{
  const f=fixture();try{
    const original=f.session.synthetic;
    f.session.synthetic=async msg=>{const admitted=await original(msg);if(msg.resume!==false&&f.run().length===1){
      f.map.get(A).status="closed";f.done();await sleep(20);
    }return admitted;};
    await start(f);await until(()=>f.run().length===2);assert.deepEqual(f.claims,[A,B]);
  }finally{f.p.dispose()}
});
test("argv runner rejects flag-shaped IDs and never evaluates a shell",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"beads-test-"));
  try{
    const runner=makeBd(dir,process.execPath);
    await assert.rejects(runner.get("--help"),/Invalid Beads ID/);
    const payload="a; echo injected";
    const result=await runner.raw(["-e","console.log(JSON.stringify(process.argv[1]))",payload]);
    assert.equal(JSON.parse(result),payload);
    await assert.rejects(runner.json(["-e","console.log('not json')","--"]),/Invalid JSON/);
  }finally{await rm(dir,{recursive:true,force:true})}
});

test("V2 plugin registers commands/tools and status without model generation", async()=>{
  const directory=await mkdtemp(join(tmpdir(),"beads-plugin-"));
  const commands=new Map(), tools=new Map(), hooks=new Map(), messages=[];
  let subscriptionClosed=false;
  const ctx={
    location:{directory}, options:{}, storage:{async get(){},async set(){}},
    command:{async transform(fn){fn({add:c=>commands.set(c.name,c)})}},
    tool:{async transform(fn){fn({add:t=>tools.set(t.name,t)})}},
    session:{
      async hook(name,fn){hooks.set(name,fn)},
      async get({sessionID}){return {id:sessionID,location:{directory}}},
      async synthetic(msg){messages.push(msg)},
    },
    event:{async *subscribe({signal}){
      await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
      subscriptionClosed=true;
    }},
  };
  try {
    const dispose=await plugin.setup(ctx);
    try {
      assert.deepEqual([...commands.keys()],["beads-init","beads-start","beads-pause","beads-resume","beads-stop","beads-status"]);
      assert.equal(tools.size,14);
      assert.equal(tools.get("beads_get").options.codemode,false);
      assert.equal(tools.get("beads_start").options.codemode,false);
      assert.deepEqual(tools.get("beads_start").input.required,["epic_id"]);
      assert.deepEqual(tools.get("beads_close").input.required,["id","reason"]);
      assert.equal(hooks.has("prompt"),true);
      assert.equal(hooks.has("context"),true);
      assert.equal(JSON.parse((await tools.get("beads_status").execute({}, {sessionID:S})).content).phase,"inactive");
      await commands.get("beads-status").execute({sessionID:S,prompt:{text:""}});
      assert.equal(messages.length,1);assert.equal(messages[0].resume,false);
      assert.match(messages[0].text,/inactive/);
      assert.match(messages[0].text,/"initialized":false/);
      await assert.rejects(tools.get("beads_get").execute({id:A},{sessionID:S}),/not initialized/);
      await mkdir(join(directory,".beads"));
      await commands.get("beads-status").execute({sessionID:S,prompt:{text:""}});
      assert.match(messages.at(-1).text,/"initialized":true/);
    } finally {dispose()}
    await until(()=>subscriptionClosed);
  } finally {await rm(directory,{recursive:true,force:true})}
});

test("agent tool beads_start passes permission and starts autopilot for the current session", {skip:process.platform==="win32"},async()=>{
  const directory=await mkdtemp(join(tmpdir(),"beads-start-tool-"));
  const tools=new Map(), messages=[], permissions=[];
  const script=join(directory,"fake-bd");
  try{
    await writeFile(script, "#!"+process.execPath+"\n"+`
const args=process.argv.slice(2);
if(args[0]==="show") console.log(JSON.stringify([{id:args[1],issue_type:"epic",status:"open",title:"e"}]));
else if(args[0]==="list"||args[0]==="ready") console.log("[]");
else process.exit(8);
`); await chmod(script,0o755);
    const ctx={
      location:{directory},options:{bdPath:script},storage:{async get(){},async set(){}},
      permission:{async assert(request){permissions.push(request)}},
      command:{async transform(){}},tool:{async transform(fn){fn({add:t=>tools.set(t.name,t)})}},
      session:{async hook(){},async get({sessionID}){return {id:sessionID,location:{directory}}},async wait(){},async synthetic(msg){messages.push(msg)}},
      event:{async *subscribe({signal}){await new Promise(r=>signal.addEventListener("abort",r,{once:true}))}}
    };
    const dispose=await plugin.setup(ctx);
    try{
      await assert.rejects(tools.get("beads_start").execute({epic_id:"proj-epic"},{sessionID:S}),/not initialized/);
      await mkdir(join(directory,".beads"));
      const result=await tools.get("beads_start").execute({epic_id:"proj-epic"},{sessionID:S,agent:"build",messageID:"m1",id:"t1"});
      assert.equal(JSON.parse(result.content).phase,"paused");
      assert.equal(permissions.length,1);
      assert.equal(permissions[0].action,"beads_start");assert.deepEqual(permissions[0].resources,["proj-epic"]);
      assert.equal(permissions[0].sessionID,S);assert.equal(permissions[0].agent,"build");
      await until(()=>messages.some(m=>m.resume===false&&/no work items/.test(m.text)));
    }finally{dispose()}
  }finally{await rm(directory,{recursive:true,force:true})}
});

// Real child process with a mock Beads CLI: no network or Dolt required.
async function fakeCLI(dir) {
  const script=join(dir,"fake-bd");
  await writeFile(script, "#!"+process.execPath+"\n"+`
const fs = require("node:fs");
const args=process.argv.slice(2);
fs.appendFileSync("calls.jsonl",JSON.stringify(args)+"\\n");
if(args[0]==="init"){
  if(fs.existsSync(".beads"))process.exit(9);
  fs.mkdirSync(".beads");
  if(fs.existsSync("fail-init"))process.exit(3);
  console.log("initialized");
}else if(args[0]==="status"){
  if(!fs.existsSync(".beads")||fs.existsSync("bad-store"))process.exit(7);
  console.log(JSON.stringify({summary:{total_issues:0}}));
}else if(args[0]==="show"){
  console.log(JSON.stringify([{id:args[1],issue_type:"task",status:"open",title:"test"}]));
}else process.exit(8);
`);
  await chmod(script,0o755);
  return script;
}
const calls = async dir => (await readFile(join(dir,"calls.jsonl"),"utf8")).trim().split("\n").map(JSON.parse);

test("explicit init is safe, idempotent and concurrent; tools work immediately", {skip:process.platform==="win32"},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"beads-init-"));
  try{
    await mkdir(join(dir,".git"));
    const bd=makeBd(dir,await fakeCLI(dir),30000,true);
    await assert.rejects(bd.get(A),/not initialized/);
    const [a,b]=await Promise.all([bd.initialize(),bd.initialize()]);
    assert.equal(a.initialized,true);assert.equal(b.initialized,true);
    assert.equal((await bd.get(A)).id,A);
    assert.equal((await bd.initialize()).alreadyInitialized,true);
    const log=await calls(dir);
    assert.deepEqual(log.filter(x=>x[0]==="init"),[["init","--quiet","--skip-hooks","--skip-agents"]]);
    assert.deepEqual(log.filter(x=>x[0]==="status"),[["status","--json"],["status","--json"]]);
  }finally{await rm(dir,{recursive:true,force:true})}
});
test("init rejects non-repository, missing executable and damaged workspace", {skip:process.platform==="win32"},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"beads-init-failure-"));
  try{
    const fake=await fakeCLI(dir),bd=makeBd(dir,fake,30000,true);
    await assert.rejects(bd.initialize(),/Git repository root/);
    await mkdir(join(dir,".git"));
    await assert.rejects(makeBd(dir,join(dir,"not-installed"),30000,true).initialize(),/executable not found/);
    await writeFile(join(dir,"bad-store"),"");
    await mkdir(join(dir,".beads"));
    await assert.rejects(bd.initialize(),/verification failed/);
    assert.equal((await calls(dir)).filter(x=>x[0]==="init").length,0);
  }finally{await rm(dir,{recursive:true,force:true})}
});
test("command and agent init are available before workspace exists and reuse live registration", {skip:process.platform==="win32"},async()=>{
  const directory=await mkdtemp(join(tmpdir(),"beads-plugin-init-"));
  const commands=new Map(),tools=new Map(),messages=[];
  try{
    await mkdir(join(directory,".git"));
    const ctx={
      location:{directory},options:{bdPath:await fakeCLI(directory)},
      storage:{async get(){},async set(){}},
      command:{async transform(fn){fn({add:c=>commands.set(c.name,c)})}},
      tool:{async transform(fn){fn({add:t=>tools.set(t.name,t)})}},
      session:{async hook(){},async get({sessionID}){return {id:sessionID,location:{directory},...(sessionID==="child"?{parentID:S}:{})}},async synthetic(msg){messages.push(msg)}},
      event:{async *subscribe({signal}){await new Promise(r=>signal.addEventListener("abort",r,{once:true}))}}
    };
    const dispose=await plugin.setup(ctx);
    try{
      await assert.rejects(tools.get("beads_init").execute({},{sessionID:"child"}),/root session/);
      await commands.get("beads-init").execute({sessionID:S,prompt:{text:""}});
      assert.match(messages.at(-1).text,/"initialized":true/);
      assert.equal(messages.at(-1).resume,false);
      const result=await tools.get("beads_get").execute({id:A},{sessionID:S});
      assert.equal(JSON.parse(result.content).id,A);
      const existing=await tools.get("beads_init").execute({},{sessionID:S});
      assert.equal(JSON.parse(existing.content).alreadyInitialized,true);
      assert.equal((await calls(directory)).filter(x=>x[0]==="init").length,1);
    }finally{dispose()}
  }finally{await rm(directory,{recursive:true,force:true})}
});


test("tool start claims synchronously while a model is busy, repeated claim is idempotent", async()=>{
  const f=fixture();let release,entered=false;
  f.session.wait=async()=>{entered=true;await new Promise(r=>release=r)};
  try{
    await f.p.init();
    await f.p.start(S,E);
    assert.equal(f.p.snapshot().current,A);
    assert.equal(f.map.get(A).status,"in_progress");
    assert.equal(f.p.snapshot().phase,"running");
    assert.deepEqual(await f.p.claim(A,S),{id:A,status:"in_progress",alreadyClaimed:true});
    await assert.rejects(f.p.claim(B,S),/current task/);
    await until(()=>entered);assert.equal(f.run().length,0);
    // Agent may complete the claimed task in the original execution.
    f.map.get(A).status="closed"; f.done();release();
    await until(()=>f.run().length===1);
    assert.match(f.run()[0].text,/proj-b/);assert.deepEqual(f.claims,[A,B]);
  }finally{release?.();f.p.dispose()}
});

test("session wait timeout pauses with diagnostic, without sending or losing claim",async()=>{
  const f=fixture({waitTimeoutMs:20});
  f.session.wait=async(_, {signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
  });
  try{await f.p.init();await f.p.start(S,E);await until(()=>f.p.snapshot().phase==="paused");
    assert.match(f.p.snapshot().reason,/wait timed out after 20 ms/);
    assert.equal(f.p.snapshot().current,A);assert.equal(f.run().length,0);
  }finally{f.p.dispose()}
});

test("request-scoped Goal filter preserves other tools and sessions",()=>{
  const make=(sessionID=S)=>({sessionID,system:[],tools:{update_goal_plan:{},get_goal:{},beads_get:{},goal_unrelated:{},custom_goal:{}}});
  const run={phase:"running",sessionID:S,current:A};
  const e=make();filterGoalTools(e,run,"active",[...goalToolIDs,"custom_goal"],true);
  assert.deepEqual(Object.keys(e.tools),["beads_get","goal_unrelated"]);
  assert.match(e.system[0].text,/already claimed/);
  const other=make("other");filterGoalTools(other,run,"active",goalToolIDs,true);assert.equal(other.system.length,0);
  const off=make();filterGoalTools(off,run,"off",goalToolIDs,true);assert.equal(off.system.length,0);
  const proj=make("other");filterGoalTools(proj,run,"project",goalToolIDs,true);assert.equal(proj.tools.get_goal,undefined);
});

test("native notification bypasses synthetic and does not invoke model",async()=>{
  const f=fixture(), notices=[];
  const p=createAutopilot({bd:f.bd,storage:f.storage,session:f.session,directory:process.cwd(),
    notify:async(sessionID,text)=>notices.push({sessionID,text}),log:{error:()=>{}}});
  try {await p.report(S,"status");assert.deepEqual(notices,[{sessionID:S,text:"status"}]);assert.equal(f.sent.length,0)}
  finally{p.dispose();f.p.dispose()}
});

test("unrelated execution success before own inbox delivery never schedules a second turn",async()=>{
  const f=fixture();
  f.session.synthetic=async msg=>{f.sent.push(msg);return {id:"own-"+f.sent.length}};
  try{
    await start(f);
    f.done(S,"stale");await sleep(20);assert.equal(f.run().length,1);
    f.p.onEvent({type:"session.inbox.delivered",id:"other-delivery",data:{sessionID:S,inboxID:"unrelated"}});
    f.done();await sleep(20);assert.equal(f.run().length,1);
    f.p.onEvent({type:"session.inbox.delivered",id:"own-delivery",data:{sessionID:S,inboxID:"own-1"}});
    f.map.get(A).status="closed";f.done();await until(()=>f.run().length===2);
    assert.deepEqual(f.claims,[A,B]);
  }finally{f.p.dispose()}
});

test("native Goal guard refuses start before claiming anything",async()=>{
  const f=fixture({verifyNoGoal:async()=>{throw Error("Native OpenCode Goal is active")}});
  try{await assert.rejects(f.p.start(S,E),/Goal is active/);assert.equal(f.claims.length,0);assert.equal(f.p.snapshot().phase,"inactive")}
  finally{f.p.dispose()}
});

test("packaged server RPC and TUI listener deliver visible status without generation",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"beads-rpc-test-"));
  const sdk=join(dir,"node_modules","@opencode","plugin");
  try{
    await mkdir(sdk,{recursive:true});
    await writeFile(join(dir,"package.json"),JSON.stringify({type:"module"}));
    await writeFile(join(sdk,"package.json"),JSON.stringify({type:"module",exports:{"./rpc":"./rpc.js","./tui":"./tui.js"}}));
    await writeFile(join(sdk,"rpc.js"),"export const Rpc={define:x=>x};");
    await writeFile(join(sdk,"tui.js"),"export const Plugin={define:x=>x};");
    for(const file of ["beads-autopilot.js","beads-rpc.js","beads-tui.js"])
      await cp(new URL(file,import.meta.url),join(dir,file));
    const server=(await import(pathToFileURL(join(dir,"beads-autopilot.js")))).default;
    const tui=(await import(pathToFileURL(join(dir,"beads-tui.js")))).default;
    const commands=new Map(),toasts=[],messages=[];
    let listener,handlers;
    const rpc=Object.assign(()=>({get:async()=>null}),{
      async register(def,impl){assert.equal(def.id,"beads-autopilot");handlers=impl;return {events:{emit:async(name,data)=>{
        assert.equal(name,"notice");listener?.({location:{directory:dir},data});
      }}}}
    });
    const ctx={location:{directory:dir},options:{},rpc,storage:{async get(){},async set(){}},
      command:{async transform(fn){fn({add:c=>commands.set(c.name,c)})}},tool:{async transform(){}},
      session:{async hook(){},async synthetic(msg){messages.push(msg)}},
      event:{async *subscribe({signal}){await new Promise(r=>signal.addEventListener("abort",r,{once:true}))}}};
    const dispose=await server.setup(ctx);
    const stop=tui.setup({location:{directory:dir},client:{rpc:()=>({events:{on(_,fn){listener=fn;return ()=>listener=null}}})},
      ui:{toast:{show:opts=>toasts.push(opts)}}});
    try{
      await commands.get("beads-status").execute({sessionID:S,prompt:{text:""}});
      assert.equal(toasts.length,1);assert.equal(toasts[0].sessionID,S);
      assert.match(toasts[0].message,/inactive/);assert.equal(messages.length,0);
      assert.equal(JSON.parse((await handlers.status({})).text).phase,"inactive");
      listener({location:{directory:"elsewhere"},data:{sessionID:S,text:"other"}});
      assert.equal(toasts.length,1);
    }finally{stop();dispose()}
  }finally{await rm(dir,{recursive:true,force:true})}
});
