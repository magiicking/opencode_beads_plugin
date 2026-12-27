import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const code=await readFile(new URL("beads-desktop.cjs",import.meta.url),"utf8");
const manifest=JSON.parse(await readFile(new URL("package.json",import.meta.url),"utf8"));
const serverContract=(await readFile(new URL("beads-rpc.js",import.meta.url),"utf8"))
  .split("// Read-only compatibility")[0].replace('import { Rpc } from "@opencode/plugin/rpc";','').replace("export const BeadsRPC","const BeadsRPC")+"\nBeadsRPC;";
const portable=vm.runInNewContext(serverContract,{Rpc:{define:x=>x}});
const plain=x=>JSON.parse(JSON.stringify(x));
const flush=()=>new Promise(r=>setImmediate(r));
const base={phase:"running",sessionID:"session-a",epicID:"epic",current:"task-a",stage:"awaiting_execution",
  initialized:true,ownsRun:true,currentTask:{title:"Example task",priority:1,status:"in_progress"},
  pendingQuestions:1,questions:[{id:"q1",task:"task-b",kind:"permission",question:"May I migrate?",phase:"pending"}],
  pollIntervalMs:15000,lastPoll:"2026-12-21T00:00:00Z",pluginVersion:"0.8.0",manualPromptCount:2,lastManualPromptAt:"2026-12-22T13:00:00Z",cacheDiagnostics:true};
function harness({response=async()=>({text:JSON.stringify(base)}),command=async()=>({text:'{"phase":"paused"}'})}={}){
  const contributions=new Map(),calls=[],opened=[],toasts=[],cleanups=[],timers=new Map(),effects=[],listeners=new Map();
  let selected,seq=0,contract;
  class Node {
    constructor(tag){this.tag=tag;this.textContent="";this.children=[];this.handlers={};}
    append(...items){this.children.push(...items)}
    replaceChildren(...items){this.children=items}
    addEventListener(name,fn){this.handlers[name]=fn}
  }
  const modules={
    "@opencode/plugin/gui":{Plugin:{define:x=>x},Command:"Command",Panel:"Panel",MenuItem:"MenuItem",ComposerPill:"ComposerPill",Style:"Style"},
    "@opencode/plugin/rpc":{Rpc:{define:x=>(contract=x,x)}},
    "solid-js":{
      createSignal(initial){let v=initial;return [()=>v,next=>{v=typeof next==="function"?next(v):next;}]},
      createEffect(fn){effects.push(fn);fn()},onCleanup(fn){cleanups.push(fn)},untrack:fn=>fn(),
    },
  };
  const sandbox={require:name=>{assert.ok(modules[name],"host does not provide "+name);return modules[name]},module:{exports:{}},
    document:{createElement:tag=>new Node(tag)},AbortController,JSON,console,
    setTimeout:fn=>{const id=++seq;timers.set(id,fn);return id},clearTimeout:id=>timers.delete(id),
    setInterval:fn=>{const id=++seq;timers.set(id,fn);return id},clearInterval:id=>timers.delete(id)};
  vm.runInNewContext(code,sandbox);
  function session(id,dir,server="server-a"){
    const client={rpc(def){assert.equal(def.id,"beads-autopilot");return {
      dashboard:(input,opts)=>{calls.push({kind:"dashboard",server,input,opts});return response(input,opts,server)},
      command:(input,opts)=>{calls.push({kind:"command",server,input,opts});return command(input,opts,server)},
      events:{on(name,fn){assert.equal(name,"notice");listeners.set(server,fn);return ()=>listeners.delete(server)}},
    }}};
    return {id,directory:dir,key:server+"\n"+id,server:{id:server,client,connected:true}};
  }
  selected=session("session-a","C:\\project-a");
  const ctx={id:"beads.autopilot",sessions:{current:()=>selected},layout:{open:(key,s,opts)=>opened.push({key,s,opts})},
    toast:{show:opts=>toasts.push(opts)},dialogs:{prompt:async()=>"epic"},
    add:(token,entry)=>{if(!contributions.has(token))contributions.set(token,[]);contributions.get(token).push(entry)}};
  sandbox.module.exports.setup(ctx);
  const cmd=name=>contributions.get("Command").find(c=>c.slash.name===name);
  const switchTo=s=>{selected=s;effects[0]()};
  const textTree=node=>[node.textContent,...node.children.flatMap(textTree)].join(" ");
  const panel=()=>contributions.get("Panel")[0].render({get session(){return selected}});
  const renderAgain=()=>effects.slice(1).forEach(f=>f());
  const dispose=()=>cleanups.forEach(fn=>fn());
  return {contributions,calls,opened,toasts,timers,listeners,contract,cmd,session,switchTo,panel,renderAgain,textTree,dispose};
}
test("desktop package exports Electron CJS bundle with exact portable RPC contract",()=>{
  assert.equal(manifest.exports["./gui-electron-legacy"],"./beads-desktop.cjs");
  assert.ok(manifest.files.includes("beads-desktop.cjs"));
  const h=harness();
  try{assert.deepEqual(plain(h.contract),plain(portable));assert.equal(h.contributions.get("Command").length,7);}
  finally{h.dispose()}
});
test("status opens actual panel with priority, pending permission and diagnostics without generation",async()=>{
  const h=harness();try{
    await flush();await h.cmd("beads-status").run();
    await flush();const p=h.panel();const text=h.textTree(p);
    assert.match(text,/P1/);assert.match(text,/May I migrate/);assert.match(text,/@agent approve q1/);
    assert.match(text,/Last monitor: 2026/);assert.match(text,/User prompt admissions: 2/);assert.match(text,/Cache context diagnostics: enabled/);assert.equal(h.opened[0].key,"beads.autopilot:main");
    assert.equal(h.calls.every(c=>c.kind==="dashboard"),true);
    assert.equal(h.calls[0].opts.location.directory,"C:\\project-a");
  }finally{h.dispose()}
});
test("GUI slash command invokes direct server RPC and surfaces success/failure",async()=>{
  const h=harness({command:async input=>{if(input.name==="beads-stop")throw Error("wrong owner");return {text:'{"phase":"paused"}'}}});
  try{await flush();await h.cmd("beads-pause").run();await flush();
    const c=h.calls.find(c=>c.kind==="command");assert.deepEqual(plain(c.input),{name:"beads-pause",sessionID:"session-a",text:""});
    assert.equal(h.toasts.at(-1).variant,"success");await h.cmd("beads-stop").run();assert.equal(h.toasts.at(-1).variant,"error");
    assert.match(h.toasts.at(-1).description,/wrong owner/);
  }finally{h.dispose()}
});
test("switching routes discards stale response and uses correct server/directory",async()=>{
  let endA;
  const h=harness({response:async(input)=>input.sessionID==="session-a"?new Promise(r=>endA=r):
    ({text:JSON.stringify({...base,currentTask:{title:"Other task",priority:3},sessionID:"session-b",questions:[]})})});
  try{
    h.switchTo(h.session("session-b","D:\\other","server-b"));await flush();
    endA({text:JSON.stringify(base)});await flush();
    const p=h.panel();assert.match(h.textTree(p),/Other task/);assert.doesNotMatch(h.textTree(p),/Example task/);
    assert.equal(h.calls[0].opts.signal.aborted,true);assert.equal(h.calls[1].server,"server-b");
    assert.equal(h.calls[1].opts.location.directory,"D:\\other");assert.equal(h.listeners.has("server-a"),false);
  }finally{h.dispose()}
});
test("server-side fallback notice is shown only in owning routed session; cleanup stops polling",async()=>{
  const h=harness();await flush();
  const notice=h.listeners.get("server-a");
  notice({data:{sessionID:"other",text:"wrong"}});assert.equal(h.toasts.length,0);
  notice({data:{sessionID:"session-a",text:"status response"}});assert.equal(h.toasts.at(-1).description,"status response");
  await flush();h.dispose();assert.equal(h.listeners.size,0);assert.equal(h.timers.size,0);
});
test("dashboard mutation buttons are disabled for other owning session",async()=>{
  const h=harness({response:async()=>({text:JSON.stringify({...base,ownsRun:false,sessionID:"other"})})});
  try{await flush();const p=h.panel();const controls=p.children[1].children;
    for(const label of ["Start","Pause","Resume","Stop"])assert.equal(controls.find(node=>node.textContent===label).disabled,true);
  }finally{h.dispose()}
});

test("desktop renders hierarchy, work time, estimates, ETA separately from due date and report history",async()=>{
  const h=harness({response:async()=>({text:JSON.stringify({...base,progress:{
    totalLeaves:3,closedLeaves:1,pendingReviews:1,actualMinutes:30,remainingKnownMinutes:45,
    unknownEstimates:1,blocked:0,etaAt:null,conditionalEtaAt:"2026-12-22T10:00:00Z",dueAt:"2026-12-25T10:00:00Z",
    totalItems:1,rows:[{id:"task-a",title:"Nested task",depth:2,estimatedMinutes:60,actualMinutes:15,remainingMinutes:45,status:"open",
      lastReport:"Tests passed",lastReportAt:"2026-12-22T09:00:00Z",estimateHistory:[{at:"2026-12-22T08:00:00Z",minutes:60,source:"agent",reason:"More tests"}]}]
  }})})});
  try{await flush();const p=h.panel(),text=h.textTree(p);
    for(const pattern of [/1 \/ 3 leaf tasks closed/,/Actual: 30 min/,/known remaining: 45 min/,/ETA: —/,/Deadline:/,/Known work only/,/Nested task/,/Tests passed/,/More tests/])assert.match(text,pattern);
    assert.ok(h.calls.every(c=>c.kind==="dashboard"));
  }finally{h.dispose()}
});

test("desktop displays background waiting without marking run paused",async()=>{
  const h=harness({response:async()=>({text:JSON.stringify({...base,stage:"waiting_for_background",
    waitingForBackground:true,backgroundJobs:[{kind:"shell"},{kind:"subagent"}]})})});
  try{await flush();const p=h.panel(),text=h.textTree(p);
    assert.match(text,/Waiting for background work/);
    assert.match(text,/2 running job\(s\): shell, subagent/);
    assert.equal(p.children[1].children.find(node=>node.textContent==="Pause").disabled,false);
    assert.equal(p.children[1].children.find(node=>node.textContent==="Resume").disabled,true);
  }finally{h.dispose()}
});
