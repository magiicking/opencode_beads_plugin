import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";
const code=await readFile(new URL("gui/init.js",import.meta.url),"utf8");
const pkg=JSON.parse(await readFile(new URL("package.json",import.meta.url),"utf8"));
const manifest=await readFile(new URL("gui/plugin.toml",import.meta.url),"utf8");
const flush=()=>new Promise(r=>setImmediate(r));
const plain=x=>JSON.parse(JSON.stringify(x));
const base={phase:"running",initialized:true,ownsRun:true,sessionID:"a",epicID:"epic",current:"task",currentTask:{title:"Task title",priority:1,status:"in_progress"},questions:[{task:"task",id:"q1",kind:"permission",question:"May I migrate?",phase:"pending"}],pendingQuestions:1,pluginVersion:"0.8.0",progress:{totalLeaves:2,closedLeaves:1,pendingReviews:0,actualMinutes:30,remainingKnownMinutes:60,unknownEstimates:0,blocked:0,totalItems:1,rows:[{id:"task",title:"Child",status:"in_progress",depth:2,estimatedMinutes:90,actualMinutes:30,lastReport:"Tests pass",estimateHistory:[{at:"2026-12-21T00:00:00Z",minutes:90,source:"agent"}]}]}};
const wrapped=d=>({ok:true,json:{data:{output:{text:JSON.stringify(d)}}}});
function harness({dashboard=async()=>wrapped(base),command=async()=>wrapped({phase:"paused"}),prompt=async()=>"epic"}={}){
    const signals=()=>{let handlers=[];let version=0;return {Connect:fn=>handlers.push(fn),Fire:(...xs)=>{version++;handlers.forEach(fn=>fn(...xs));},Version:()=>version};};
    const routed=signals(),connected=signals(),event=signals(),disposing=signals(),timers=new Map(),calls=[],toasts=[],opened=[],commands=[],panels=[],pills=[];
    let next=0,session={id:"a",serverId:"local",directory:"C:\\project-a"},live=true;
    const services={Sessions:{Routed:()=>session,RoutedChanged:routed},Server:{IsLive:()=>live,Connected:connected,OnEvent:(name,opts)=>{assert.equal(name,"rpc.beads-autopilot.notice");assert.equal(opts.allServers,true);return event;},RpcAsync:(id,method,input,opts)=>{assert.equal(id,"beads-autopilot");calls.push(plain({method,input,opts}));return method==="dashboard"?dashboard(input,opts):command(input,opts);}},Layout:{OpenPanel:(id,opts)=>opened.push(plain({id,opts}))},Toast:{Info:(...args)=>toasts.push(args),Success:(...args)=>toasts.push(args),Error:(...args)=>toasts.push(args)},Dialog:{PromptAsync:prompt},I18n:{Date:ms=>new Date(ms).toISOString()}};
    const ui={text:(text,props)=>({text,props}),col:(props,children)=>({props,children}),row:(props,children)=>({props,children}),button:props=>({button:props.text,props}),progressBar:props=>({progress:props.value,props})};
    const sandbox={module:{exports:null},require:name=>name==="@opencode/plugin"?{defineWindow:x=>x}:name==="@opencode/ui"?ui:assert.fail(name),task:{spawn:f=>f(),delay:(s,f)=>{assert.equal(s,15);timers.set(++next,f);return next;},cancel:id=>timers.delete(id)}};
    vm.runInNewContext(code,sandbox);
    sandbox.module.exports({GetService:n=>services[n],CreateSignal:signals,Disposing:disposing,AddPanel:p=>panels.push(p),AddCommand:c=>commands.push(c),AddComposerPill:p=>pills.push(p)});
    const panel=()=>panels[0].render({Memo:(_id,_v,f)=>f(),Handler:f=>f},{sessionId:session.id,directory:session.directory});
    const nodeList=(node)=>[node,...(node.children??[]).flatMap(nodeList)];
    return {calls,toasts,opened,commands,panels,pills,timers,cmd:name=>commands.find(c=>c.slash.name===name),text:()=>nodeList(panel()).map(n=>n.text??n.button??"").join("\n"),button:name=>nodeList(panel()).find(n=>n.button===name)?.props,pill:()=>pills[0].show({sessionId:session.id,directory:session.directory}),switchTo:s=>{session=s;routed.Fire(s);},connected:up=>{live=up;connected.Fire(up);},event:e=>event.Fire(e),tick:()=>{const [id,f]=timers.entries().next().value;timers.delete(id);f();},dispose:()=>disposing.Fire()};
}
test("Rune native manifest and package exports, legacy Electron isolated",()=>{
    assert.equal(pkg.exports["./gui-experimental"],"./gui/plugin.toml");assert.ok(pkg.files.includes("gui"));assert.match(manifest,/contract = "1\.22"/);assert.match(manifest,/capabilities = \["server-rpc"\]/);assert.ok(manifest.includes(`version = "${pkg.version}"`));
});
test("native dashboard, pill, controls and status use scoped RPC only",async()=>{
    const h=harness();await flush();assert.equal(h.panels[0].title,"Beads");assert.equal(h.commands.length,7);assert.match(h.text(),/Task title/);assert.match(h.text(),/P1/);assert.match(h.text(),/1 \/ 2 leaf tasks closed/);assert.match(h.text(),/Tests pass/);assert.match(h.text(),/@agent approve q1/);assert.match(h.pill().label,/running/);assert.equal(h.button("Pause").disabled,false);
    await h.cmd("beads-dashboard").run();assert.equal(h.opened[0].id,"main");assert.deepEqual(h.calls[0],{method:"dashboard",input:{sessionID:"a"},opts:{server:"local",directory:"C:\\project-a",timeout:35}});assert.ok(h.calls.every(c=>c.method==="dashboard"));
    await h.button("Pause").onPress();await flush();assert.deepEqual(h.calls.find(c=>c.method==="command").input,{name:"beads-pause",sessionID:"a",text:""});assert.match(h.text(),/Last command result/);h.dispose();assert.equal(h.timers.size,0);
});
test("stale results and notices never leak between servers or directories",async()=>{
    let resolve;const h=harness({dashboard:async(_,opts)=>opts.server==="local"?new Promise(r=>resolve=r):wrapped({...base,epicID:"new-epic",ownsRun:false})});
    h.switchTo({id:"a",serverId:"remote",directory:"/other"});await flush();resolve(wrapped({...base,epicID:"old-epic"}));await flush();assert.match(h.text(),/new-epic/);assert.doesNotMatch(h.text(),/old-epic/);assert.equal(h.button("Pause").disabled,true);
    h.event({serverId:"local",data:{sessionID:"a",text:"wrong-server"}});h.event({serverId:"remote",directory:"/wrong",data:{sessionID:"a",text:"wrong-directory"}});assert.equal(h.toasts.length,0);
    h.event({serverId:"remote",directory:"/other",data:{data:{sessionID:"a",text:"notice"}}});await flush();assert.match(h.text(),/notice/);assert.equal(h.toasts.length,1);
    h.connected(false);assert.equal(h.timers.size,0);h.connected(true);await flush();assert.equal(h.timers.size,1);const n=h.calls.length;h.tick();await flush();assert.equal(h.calls.length,n+1);h.dispose();
});
test("command failure visible, no automatic retry; duplicate starts guarded",async()=>{
    let resolve;const h=harness({prompt:()=>new Promise(r=>resolve=r),command:async()=>({ok:false,status:504,error:"timeout"})});await flush();const a=h.cmd("beads-start").run();await h.cmd("beads-start").run();resolve("epic task");await a;await flush();assert.equal(h.calls.filter(c=>c.method==="command").length,1);assert.match(h.text(),/Refresh status before retrying/);h.dispose();
});
