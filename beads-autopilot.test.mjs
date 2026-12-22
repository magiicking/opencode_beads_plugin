import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import plugin, { createAutopilot, inspectEpic, makeBd, assertDescendantsClosed, filterGoalTools, goalToolIDs } from "./beads-autopilot.js";
import { mkdtemp, mkdir, rm, writeFile, readFile, chmod, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const epic = id => ({id,issue_type:"epic",status:"open",title:id});
const task = (id, status="open", extra={}) => ({id,issue_type:"task",status,title:id,priority:2,...extra});
const E = "proj-epic", A = "proj-a", B = "proj-b", S = "ses-main", N = "proj-nested";
function fixture({maxAttempts=3,maxTurns=100,waitTimeoutMs=3600000,verifyNoGoal,stored=null,items=[task(A),task(B)],ready=null,nested={},clock,reportIntervalMs}={}) {
  const map = new Map([[E,epic(E)],...[...items,...Object.values(nested).flat()].map(x=>[x.id,x])]);
  const children = new Map([[E,items.map(x=>x.id)],...Object.entries(nested).map(([id,list])=>[id,list.map(x=>x.id)])]);
  const sent=[], claims=[], errors=[];
  let saved=stored;const data=new Map(), comments=new Map();let commentSeq=0;
  const bd = {
    async get(id) {const i=map.get(id);if (!i) throw Error("not found");return {...i};},
    async children(id) {return (children.get(id)||[]).map(id=>({...map.get(id)}));},
    async ready() {return (ready || [...map.keys()]).map(id=>map.get(id)||task(id)).filter(i=>i.status==="open"&&!i.assignee).map(i=>({...i}));},
    async comments(id) {return structuredClone(comments.get(id)||[]);},
    async comment(id,text) {const c={id:++commentSeq,text,author:"local"};if(!comments.has(id))comments.set(id,[]);comments.get(id).push(c);return c;},
    async waitingStatus(){return "blocked";},
    async setWaiting(id,status,assignee){const i=map.get(id);assert.equal(i.assignee,assignee);i.status=status;i.assignee="";i.labels=["waiting-for-user"];},
    async resolveWaiting(id,status,approved){const i=map.get(id);assert.equal(i.status,status);assert.equal(i.assignee,"");i.status=approved?"open":"blocked";i.labels=[];},
    async releaseParent(id,assignee){const i=map.get(id);assert.equal(i.status,"in_progress");assert.equal(i.assignee,assignee);i.status="open";i.assignee="";return {...i};},
    async close(id){map.get(id).status="closed";},
    async update(id,fields){const i=map.get(id);if(fields.estimate!==undefined)i.estimated_minutes=fields.estimate;return {...i};},
    async create(title,description,type,parent,signal,estimate){const id=parent+"."+((children.get(parent)||[]).length+1);const i=task(id,"open",{title,description,issue_type:type,parent,estimated_minutes:estimate});map.set(id,i);if(!children.has(parent))children.set(parent,[]);children.get(parent).push(id);return {...i};},
    async claim(id) {const i=map.get(id);if (i.status!=="open"||i.assignee) throw Error("claim refused");claims.push(id);i.status="in_progress";i.assignee="agent";},
  };
  const storage = {async get(k){return k.startsWith("run:")?saved:data.get(k)},async set(k,v){if(k.startsWith("run:"))saved=structuredClone(v);else data.set(k,structuredClone(v))}};
  const session = {
    async get({sessionID}) {return {id:sessionID,location:{directory:process.cwd()},...(sessionID==="child"?{parentID:S}:{})};},
    async wait(){},
    async synthetic(msg){sent.push(msg);const id="msg-"+sent.length;
      if(msg.resume!==false) p.onEvent({type:"session.inbox.delivered",id:"del-"+id,data:{sessionID:msg.sessionID,inboxID:id}});
      return {id};},
  };
  const p = createAutopilot({bd,storage,session,directory:process.cwd(),maxAttempts,maxTurns,waitTimeoutMs,verifyNoGoal,clock,reportIntervalMs,log:{error:e=>errors.push(e)}});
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
    try{await start(f);assert.equal(f.p.snapshot().phase,f.map.has(A)?"waiting_for_tasks":"paused");assert.equal(f.run().length,0)}finally{f.p.dispose()}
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
    await assert.rejects(runner.json(["-e","console.log('not json')","dummy"]),/Invalid JSON/);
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
      assert.equal(tools.size,23);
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
    let listener,handlers,keymap;const dialogs=[];
    const rpc=Object.assign(()=>({get:async()=>null}),{
      async register(def,impl){assert.equal(def.id,"beads-autopilot");handlers=impl;return {events:{emit:async(name,data)=>{
        assert.equal(name,"notice");listener?.({location:{directory:dir},data});
      }}}}
    });
    const ctx={location:{directory:dir},options:{},rpc,storage:{async get(){},async set(){}},
      command:{async transform(fn){fn({add:c=>commands.set(c.name,c)})}},tool:{async transform(){}},
      session:{async hook(){},async get({sessionID}){return {id:sessionID,location:{directory:sessionID==="outside"?"elsewhere":dir}}},async synthetic(msg){messages.push(msg)}},
      event:{async *subscribe({signal}){await new Promise(r=>signal.addEventListener("abort",r,{once:true}))}}};
    const dispose=await server.setup(ctx);
    const stop=tui.setup({location:{directory:dir},client:{rpc:()=>({command:async input=>handlers.command(input),events:{on(_,fn){listener=fn;return ()=>listener=null}}})},
      keymap:{layer:fn=>keymap=fn()},ui:{router:{current:()=>({type:"session",sessionID:S})},dialog:{alert:async opts=>dialogs.push(opts)},toast:{show:opts=>toasts.push(opts)}}});
    try{
      await commands.get("beads-status").execute({sessionID:S,prompt:{text:""}});
      assert.equal(toasts.length,1);assert.equal(toasts[0].sessionID,S);
      assert.match(toasts[0].message,/inactive/);assert.equal(messages.length,0);
      assert.equal(JSON.parse((await handlers.status({})).text).phase,"inactive");
      const dashboard=JSON.parse((await handlers.dashboard({sessionID:S})).text);
      assert.equal(dashboard.phase,"inactive");assert.deepEqual(dashboard.questions,[]);assert.equal(dashboard.pluginVersion,"0.6.0");
      await assert.rejects(handlers.dashboard({sessionID:"outside"}),/not in this Beads project/);
      await assert.rejects(handlers.command({name:"beads-init",sessionID:"outside",text:""}),/root session/);
      await keymap.commands.find(c=>c.slash.name==="beads-status").run();
      assert.match(dialogs[0].message,/inactive/);assert.equal(messages.length,0);
      listener({location:{directory:"elsewhere"},data:{sessionID:S,text:"other"}});
      assert.equal(toasts.length,1);
    }finally{stop();dispose()}
  }finally{await rm(dir,{recursive:true,force:true})}
});

test("ask releases assignment, continues other work in same session, then resumes from ordinary reply",async()=>{
  const f=fixture();try{
    await start(f);
    await f.bd.comment(A,"old answer before question");
    const q=await f.p.ask(A,S,"question","Which DB?");
    assert.equal(q.status,"waiting_for_user");
    assert.equal(f.map.get(A).status,"blocked");assert.equal(f.map.get(A).assignee,"");
    assert.throws(()=>f.p.assertMutable(A,S),/awaiting/);
    await f.p.poll();assert.equal(f.run().length,1);
    f.done();await until(()=>f.run().length===2);assert.deepEqual(f.claims,[A,B]);
    await f.bd.comment(A,"[beads-agent] not a reply");
    await f.p.poll();assert.equal(f.map.get(A).status,"blocked");
    await f.bd.comment(A,"PostgreSQL");
    await f.p.poll();assert.equal(f.map.get(A).status,"open");assert.equal(f.run().length,2);
    f.map.get(B).status="closed";f.done();await until(()=>f.run().length===3);
    assert.deepEqual(f.claims,[A,B,A]);assert.equal(f.run()[2].sessionID,S);
    assert.equal(f.p.questions(A)[0].reply.text,"PostgreSQL");
    await f.p.poll();assert.equal(f.run().length,3);
  }finally{f.p.dispose()}
});
test("permission requires explicit matching token, no LLM while waiting, duplicates are inert",async()=>{
  const f=fixture({items:[task(A)]});try{
    await start(f);const q=await f.p.ask(A,S,"permission","May I migrate?");
    f.done();await until(()=>f.p.snapshot().phase==="waiting_for_user");
    for(const text of ["yes","@agent reply "+q.question_id+" yes","@agent approve wrong","[beads-agent] @agent approve "+q.question_id]){
      await f.bd.comment(A,text);await f.p.poll();assert.equal(f.map.get(A).status,"blocked");
    }
    assert.equal(f.run().length,1);
    await f.bd.comment(A,"@agent approve "+q.question_id);
    await f.p.poll();await until(()=>f.run().length===2);
    await f.bd.comment(A,"@agent approve "+q.question_id);
    await f.p.poll();assert.equal(f.run().length,2);
    assert.equal(f.p.questions(A)[0].phase,"answered");
  }finally{f.p.dispose()}
});
test("denial stays blocked and does not wake; pause and stop never auto-resume",async()=>{
  for(const mode of ["deny","pause","stop"]){
    const f=fixture({items:[task(A)]});try{
      await start(f);const q=await f.p.ask(A,S,"permission","May I migrate?");
      f.done();await until(()=>f.p.snapshot().phase==="waiting_for_user");
      if(mode!=="deny") await f.p.commandPause(S,mode==="stop");
      await f.bd.comment(A,"@agent "+(mode==="deny"?"deny":"approve")+" "+q.question_id);
      await f.p.poll();await sleep(20);
      assert.equal(f.run().length,1);assert.equal(f.map.get(A).status,"blocked");
      if(mode==="deny") assert.equal(f.p.questions(A)[0].phase,"denied");
    }finally{f.p.dispose()}
  }
});
test("manual dependencies and priorities are reevaluated without interrupting an execution",async()=>{
  const f=fixture({items:[task(A),task(B),task("proj-c")]});try{
    await start(f);f.map.get("proj-c").priority=0;
    await f.p.poll();assert.equal(f.run().length,1);
    f.map.get(A).status="closed";f.done();await until(()=>f.run().length===2);assert.equal(f.p.snapshot().current,"proj-c");
  }finally{f.p.dispose()}
});
test("waiting run wakes for manually available work, paused run does not",async()=>{
  const f=fixture({items:[task(A,"blocked")]});try{
    await start(f);assert.equal(f.p.snapshot().phase,"waiting_for_tasks");
    f.map.get(A).status="open";await f.p.poll();await until(()=>f.run().length===1);assert.deepEqual(f.claims,[A]);
  }finally{f.p.dispose()}
});
test("question ledger survives restart, old replies are not reused",async()=>{
  const f=fixture({items:[task(A)]});let p;
  try{
    await start(f);const q=await f.p.ask(A,S,"question","Which DB?");
    f.done();await until(()=>f.p.snapshot().phase==="waiting_for_user");f.p.dispose();
    p=createAutopilot({bd:f.bd,storage:f.storage,session:f.session,directory:process.cwd(),log:{error:()=>{}}});
    await p.init();assert.equal(p.snapshot().phase,"paused");assert.equal(p.questions(A)[0].id,q.question_id);
    await f.bd.comment(A,"SQLite");await p.poll();assert.equal(f.map.get(A).status,"blocked");
    await p.resume(S);await until(()=>p.snapshot().phase==="running");assert.equal(f.map.get(A).status,"in_progress");
    assert.equal(p.questions(A)[0].reply.text,"SQLite");
  }finally{p?.dispose();f.p.dispose()}
});

test("reply already received when asking turn ends does not pause on unassigned task",async()=>{
 const f=fixture({items:[task(A)]});try{await start(f);await f.p.ask(A,S,"question","Which DB?");await f.bd.comment(A,"SQLite");f.done();await until(()=>f.run().length===2);assert.deepEqual(f.claims,[A,A]);}finally{f.p.dispose()}
});

test("guarded question CLI uses explicit arguments, no interpolated shell, validates stable IDs",{skip:process.platform==="win32"},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"beads-async-cli-"));
  try{
    const exe=join(dir,"fake-bd");
    await writeFile(exe,"#!"+process.execPath+"\n"+`
const fs=require("node:fs");
const args=process.argv.slice(2);
fs.appendFileSync("calls.jsonl",JSON.stringify(args)+"\\n");
if(args[0]==="comments"&&args[1]==="add")console.log(JSON.stringify({id:"c1",text:args[5]}));
else if(args[0]==="comments")console.log(JSON.stringify([{id:"c1",text:"hello"}]));
else if(args[0]==="update")console.log("{}");
else if(args[0]==="statuses")console.log(JSON.stringify({custom_statuses:[{name:"waiting_for_user",category:"frozen"}]}));
else process.exit(8);
`);
    await chmod(exe,0o755);
    const bd=makeBd(dir,exe,30000,false,true);
    assert.equal(await bd.waitingStatus(),"waiting_for_user");
    await bd.comment(A,"--dangerous-looking; not a shell");
    assert.equal((await bd.comments(A))[0].id,"c1");
    await bd.setWaiting(A,"blocked","agent");
    await bd.resolveWaiting(A,"blocked",true);
    const args=await calls(dir);
    assert.deepEqual(args[1],["comments","add",A,"--json","--","--dangerous-looking; not a shell"]);
    assert.ok(args[3].includes("--if-assignee=agent"));assert.ok(args[3].includes("--assignee="));
    assert.ok(args[4].includes("--if-status=blocked"));assert.ok(args[4].includes("--remove-label=waiting-for-user"));
  }finally{await rm(dir,{recursive:true,force:true})}
});
test("manual pause during comment query prevents reopening and wake",async()=>{
  const f=fixture({items:[task(A)]});let release;
  try{
    await start(f);const q=await f.p.ask(A,S,"question","Question?");
    f.done();await until(()=>f.p.snapshot().phase==="waiting_for_user");
    await f.bd.comment(A,"@agent reply "+q.question_id+" answer");
    const old=f.bd.comments;let entered=false;
    f.bd.comments=async id=>{entered=true;await new Promise(r=>release=r);return old(id)};
    const poll=f.p.poll();await until(()=>entered);await f.p.commandPause(S);release();await poll;
    assert.equal(f.run().length,1);assert.equal(f.map.get(A).status,"blocked");
  }finally{release?.();f.p.dispose()}
});


test("dashboard reads current priority and pending questions without scheduling or mutation",async()=>{
  const f=fixture();try{
    await start(f);
    f.map.get(A).priority=1;
    const d=await f.p.dashboard(S);assert.equal(d.currentTask.id,A);assert.equal(d.currentTask.priority,1);assert.equal(d.ownsRun,true);
    const q=await f.p.ask(A,S,"permission","Allow migration?");
    const pending=await f.p.dashboard("another");
    assert.equal(pending.ownsRun,false);assert.equal(pending.pendingQuestions,1);
    assert.deepEqual(pending.questions.map(x=>x.id),[q.question_id]);
    assert.equal(f.run().length,1);assert.deepEqual(f.claims,[A]);
    assert.equal(f.map.get(A).status,"blocked");
  }finally{f.p.dispose()}
});

test("dashboard drops stale current task detail when task switches during query",async()=>{
  const f=fixture();let release;
  try{
    await start(f);
    const get=f.bd.get;let hold=true;
    f.bd.get=async id=>{if(id===A&&hold){hold=false;await new Promise(r=>release=r)}return get(id)};
    const request=f.p.dashboard(S);await until(()=>!!release);
    f.map.get(A).status="closed";f.done();await until(()=>f.p.snapshot().current===B);
    release();const d=await request;assert.equal(d.current,B);assert.equal(d.currentTask,null);
  }finally{release?.();f.p.dispose()}
});

test("arbitrary explicit parent tree, leaf priority and parent closure gate",async()=>{
  const C="child", D="grandchild", f=fixture({items:[task(A,"open",{priority:0}),task(B,"open",{priority:3})],
    nested:{[A]:[task(C,"open",{priority:0})],[C]:[task(D,"open",{priority:1})]}});
  try {
    // Production path: parent comes from list JSON, even without dotted IDs.
    const relation=new Map([[A,E],[B,E],[C,A],[D,C]]);
    f.bd.all=async()=>[...f.map.values()].map(i=>({...i,parent:relation.get(i.id)}));
    const tree=await inspectEpic(f.bd,E);
    assert.deepEqual(tree.ready.map(i=>i.id),[D,B]);assert.equal(tree.depths.get(D),3);
    await assert.rejects(assertDescendantsClosed(f.bd,A),/unfinished descendants/);
    f.map.get(D).status="closed";
    assert.deepEqual((await inspectEpic(f.bd,E)).ready.map(i=>i.id),[C,B]);
    f.map.get(C).status="closed";
    await assertDescendantsClosed(f.bd,A);
    assert.deepEqual((await inspectEpic(f.bd,E)).ready.map(i=>i.id),[A,B]);
    f.map.get(A).status="blocked";f.map.get(D).status="open";f.map.get(C).status="open";
    assert.deepEqual((await inspectEpic(f.bd,E)).ready.map(i=>i.id),[B]);
  }finally{f.p.dispose()}
});
test("decomposition releases current parent only on safe boundary, executes child first then reviews parent",async()=>{
  const f=fixture({items:[task(A)]});try{
    await start(f);
    const child=await f.p.addSubtask(A,"Test","Acceptance",10,S);
    assert.equal(f.map.get(A).status,"in_progress");assert.equal(f.run().length,1);
    await assert.rejects(f.p.closeTask(A,"premature",S),/unfinished descendants/);
    await assert.rejects(f.p.addSubtask(A,"Bad","Other session",10,"other"),/owning session/);
    f.done();await until(()=>f.run().length===2);
    assert.equal(f.map.get(A).status,"open");assert.equal(f.p.snapshot().current,child.id);
    await f.p.closeTask(child.id,"verified",S);f.done();await until(()=>f.run().length===3);
    assert.equal(f.p.snapshot().current,A);assert.match(f.run()[2].text,/verify the parent/);
    await f.p.closeTask(A,"verified",S);f.done();await until(()=>f.p.snapshot().phase==="completed");
    assert.deepEqual(f.claims,[A,child.id,A]);
  }finally{f.p.dispose()}
});
test("manual closure with unfinished descendant pauses rather than declares completion",async()=>{
  const f=fixture({items:[task(A,"closed")],nested:{[A]:[task(B)]}});try{
    await start(f);assert.equal(f.p.snapshot().phase,"paused");assert.match(f.p.snapshot().reason,/Closed parent/);assert.equal(f.claims.length,0);
  }finally{f.p.dispose()}
});
test("native estimate/report, observed board edit, actual time, safe context reminders, pause and restart",async()=>{
  let t=1_800_000_000_000;const f=fixture({clock:()=>t,reportIntervalMs:60000,items:[task(A,"open",{due_at:"2027-01-01T00:00:00Z"})]});
  try {
    await start(f);
    assert.match(f.p.reminder(S),/initial/);assert.equal(f.p.reminder(S),null);
    await f.p.estimate(A,10,"Initial",S);
    await f.p.progressReport(A,"Read code","Write test",S);
    t+=60000;await f.p.poll();
    assert.match(f.p.reminder(S),/safe boundary/);assert.equal(f.p.reminder(S),null);assert.equal(f.run().length,1);
    let p=(await f.p.dashboard(S)).progress;
    assert.equal(p.actualMinutes,1);assert.equal(p.remainingKnownMinutes,9);assert.equal(p.etaAt,new Date(t+9*60000).toISOString());
    assert.equal(p.rows[0].dueAt,"2027-01-01T00:00:00Z");
    f.map.get(A).estimated_minutes=15;await f.p.poll();p=(await f.p.dashboard(S)).progress;
    assert.deepEqual(p.rows[0].estimateHistory.map(v=>v.minutes),[10,15]);assert.equal(p.rows[0].lastReport,"Read code\nNext: Write test");
    assert.equal((await f.bd.comments(A)).length,2);assert.match((await f.bd.comments(A))[0].text,/beads-agent estimate/);
    await f.p.commandPause(S);t+=10*60000;await f.p.poll();
    p=(await f.p.dashboard(S)).progress;assert.equal(p.actualMinutes,1);assert.equal(p.etaAt,null);
    const restored=createAutopilot({bd:f.bd,storage:f.storage,session:f.session,directory:process.cwd(),clock:()=>t,log:{}});
    await restored.init();try{assert.equal((await restored.dashboard(S)).progress.actualMinutes,1);assert.equal(restored.snapshot().phase,"paused");}finally{restored.dispose();}
  }finally{f.p.dispose()}
});
test("waiting for user excludes waiting time and reports cannot answer the question",async()=>{
  let t=1_800_000_000_000;const f=fixture({clock:()=>t,items:[task(A)]});try{
    await start(f);t+=120000;
    await f.p.ask(A,S,"question","Which?",undefined);f.done();
    await until(()=>f.p.snapshot().phase==="waiting_for_user");
    await f.bd.comment(A,"[beads-agent report] not a user reply");t+=600000;await f.p.poll();
    assert.equal(f.p.snapshot().phase,"waiting_for_user");
    assert.equal((await f.p.dashboard(S)).progress.actualMinutes,2);
    await f.bd.comment(A,"Use A");await f.p.poll();await until(()=>f.run().length===2);
    t+=60000;await f.p.poll();
    assert.equal((await f.p.dashboard(S)).progress.actualMinutes,3);
  }finally{f.p.dispose()}
});
test("parent budgets never double count, explicit final review estimate enables full ETA",async()=>{
  let t=1_800_000_000_000;
  const f=fixture({clock:()=>t,items:[task(A,"open",{estimated_minutes:100})],nested:{[A]:[task(B,"open",{estimated_minutes:20})]}});try{
    await start(f);let p=(await f.p.dashboard(S)).progress;
    assert.equal(p.totalLeaves,1);assert.equal(p.remainingKnownMinutes,20);assert.equal(p.unknownEstimates,1);assert.equal(p.etaAt,null);
    await f.p.closeTask(B,"verified",S);f.done();await until(()=>f.run().length===2);
    await f.p.estimate(A,5,"Final review",S);p=(await f.p.dashboard(S)).progress;
    assert.equal(p.closedLeaves,1);assert.equal(p.pendingReviews,1);assert.equal(p.remainingKnownMinutes,5);assert.equal(p.etaAt,new Date(t+300000).toISOString());
  }finally{f.p.dispose()}
});
