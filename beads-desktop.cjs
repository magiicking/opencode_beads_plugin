// OpenCode Desktop 2.5.x (Electron) GUI API. This is a dependency-free,
// single CommonJS bundle: the host supplies these exact modules.
const { Plugin, Command, Panel, MenuItem, ComposerPill, Style } = require("@opencode/plugin/gui");
const { Rpc } = require("@opencode/plugin/rpc");
const { createSignal, createEffect, onCleanup, untrack } = require("solid-js");

// Portable contract mirrors beads-rpc.js; tests check for drift.
const string = {type:"string"};
const output = {type:"object",properties:{text:string},required:["text"],additionalProperties:false};
const BeadsRPC = Rpc.define({
  id:"beads-autopilot",
  methods:{
    command:{input:{type:"object",properties:{name:string,sessionID:string,text:string},required:["name","sessionID","text"],additionalProperties:false},output},
    dashboard:{input:{type:"object",properties:{sessionID:string},required:["sessionID"],additionalProperties:false},output},
    status:{input:{type:"object",additionalProperties:false},output},
  },
  events:{notice:{schema:{type:"object",properties:{sessionID:string,text:string},required:["sessionID","text"],additionalProperties:false}}},
});
const commands = [
  ["beads-status","Status and dashboard"],["beads-init","Initialize Beads"],
  ["beads-start","Start autopilot"],["beads-pause","Pause autopilot"],
  ["beads-resume","Resume autopilot"],["beads-stop","Stop autopilot"],
];
const armed = phase => ["starting","running","waiting_for_user","waiting_for_tasks"].includes(phase);
const errorText = err => String(err?.message ?? err).slice(0,1000);
const duration = value => value==null?"—":value<60?value+" min":Math.floor(value/60)+"h "+Math.round(value%60)+"m";
const date = value => value?new Date(value).toLocaleString():"—";
const format = text => {try{return JSON.stringify(JSON.parse(text),null,2)}catch{return String(text)}};
const sameDirectory=(a,b)=>{
  if(a===b)return true;
  if(typeof a!=="string"||typeof b!=="string")return false;
  const windows=/^[a-z]:[\\/]|^\\\\/i;
  return windows.test(a)&&windows.test(b)&&a.replace(/\\/g,"/").toLowerCase()===b.replace(/\\/g,"/").toLowerCase();
};
const parse = res => {
  const value=JSON.parse(res.text);
  if(!value||typeof value.phase!=="string"||!Array.isArray(value.questions)) throw Error("Invalid Beads dashboard response");
  return value;
};
const targetOf = session => {
  if(!session?.id || !session.server?.connected || !session.server.client || !session.directory) return null;
  return {key:JSON.stringify([session.server.id,session.id,session.directory]),id:session.id,
    directory:session.directory,client:session.server.client};
};

module.exports = Plugin.define({
  setup(ctx) {
    const [view,setView]=createSignal({key:null,data:null,error:null,loading:false,result:null,busy:false});
    let target=null, generation=0, controller=null, pollTimer=null, unsubscribe=null, disposed=false;
    const mutations=new Set();
    const current=()=>ctx.sessions.current();
    const panelKey=ctx.id+":main";
    const matches=t=>!disposed&&target===t;
    const patch=(t,fields)=>{if(matches(t))setView(v=>({...v,...fields}));};
    const stopWatch=()=>{
      generation++;controller?.abort();controller=null;
      if(pollTimer!==null)clearInterval(pollTimer);
      pollTimer=null;unsubscribe?.();unsubscribe=null;
    };
    const refresh=async(t=target)=>{
      if(!t||!matches(t)||controller||mutations.has(t.key))return;
      const attempt=++generation, abort=new AbortController();controller=abort;
      const timeout=setTimeout(()=>abort.abort(),35000);
      patch(t,{loading:true});
      try{
        const data=parse(await t.client.rpc(BeadsRPC).dashboard({sessionID:t.id},
          {location:{directory:t.directory},signal:abort.signal}));
        if(matches(t)&&attempt===generation&&!abort.signal.aborted)patch(t,{data,error:null});
      }catch(err){
        if(matches(t)&&attempt===generation)patch(t,{error:abort.signal.aborted?"Beads status request timed out":errorText(err)});
      }finally{
        clearTimeout(timeout);
        if(matches(t)&&attempt===generation){controller=null;patch(t,{loading:false});}
      }
    };
    const attach=t=>{
      stopWatch();target=t;
      setView({key:t?.key??null,data:null,error:null,loading:false,result:null,busy:!!t&&mutations.has(t.key)});
      if(!t)return;
      try{
        unsubscribe=t.client.rpc(BeadsRPC).events.on("notice",event=>{
          if(!matches(t)||event.data?.sessionID!==t.id)return;
          if(event.location?.directory && !sameDirectory(event.location.directory,t.directory))return;
          // Covers server commands invoked by Desktop's generic slash handling as well.
          if(!mutations.has(t.key)) {
            patch(t,{result:format(event.data.text)});
            ctx.toast.show({title:"Beads",description:String(event.data.text).slice(0,400),duration:8000});
            void refresh(t);
          }
        });
      }catch(err){patch(t,{error:errorText(err)});}
      void refresh(t);
      pollTimer=setInterval(()=>void refresh(t),15000);
    };
    // Capture the actual routed server and directory; never use the default server.
    createEffect(()=>{
      const next=targetOf(current());
      untrack(()=>{
        if(next?.key===target?.key&&next?.client===target?.client)return;
        attach(next);
      });
    });
    function open(session) {
      if(session)ctx.layout.open(panelKey,session,{tab:"select"});
    }
    async function run(name,input="",session=current()) {
      if(disposed||!session)return;
      const t=targetOf(session);
      if(!t){ctx.toast.show({title:"Beads",description:"Session server is offline",variant:"error"});return;}
      if(name==="beads-status"){
        open(session);
        // Use the richer read-only dashboard. No synthetic chat message.
        if(target?.key===t.key)await refresh(target);
        return;
      }
      if(name==="beads-start"&&!input.trim()){
        const value=await ctx.dialogs.prompt({title:"Start Beads autopilot",description:"Epic ID, optionally followed by the current in-progress task ID",placeholder:"EPIC [CURRENT]"});
        if(!value||disposed||targetOf(current())?.key!==t.key||targetOf(current())?.client!==t.client)return;
        input=value;
      }
      if(disposed||mutations.has(t.key))return;
      mutations.add(t.key);
      const watch=target?.key===t.key?target:null;
      if(watch){
        generation++;controller?.abort();controller=null;
        patch(watch,{busy:true,loading:false,result:null,error:null});
      }
      open(session);
      const abort=new AbortController();
      // Never retry a mutation automatically: a timeout can leave the outcome unknown.
      const timeout=setTimeout(()=>abort.abort(),120000);
      try{
        const res=await t.client.rpc(BeadsRPC).command({name,sessionID:t.id,text:input.trim()},
          {location:{directory:t.directory},signal:abort.signal});
        if(typeof res?.text!=="string")throw Error("Invalid Beads command response");
        if(disposed)return;
        const active=target?.key===t.key&&target.client===t.client?target:null;
        if(active)patch(active,{result:format(res.text)});
        ctx.toast.show({title:"Beads: "+name,description:String(res.text).slice(0,400),variant:"success",duration:8000});
      }catch(err){
        if(disposed)return;
        const message=abort.signal.aborted?"Command timed out; refresh status before retrying.":errorText(err);
        const active=target?.key===t.key?target:null;
        if(active)patch(active,{error:message,result:message});
        ctx.toast.show({title:"Beads: command failed",description:message,variant:"error",duration:10000});
      }finally{
        clearTimeout(timeout);mutations.delete(t.key);
        const active=target?.key===t.key?target:null;
        if(active){patch(active,{busy:false});void refresh(active);}
      }
    }
    ctx.add(Style,`
      .beads-desktop-panel{height:100%;overflow:auto;padding:16px;box-sizing:border-box;font:inherit;color:var(--text-base);display:flex;flex-direction:column;gap:14px}
      .beads-desktop-panel h2,.beads-desktop-panel h3,.beads-desktop-panel p{margin:0}
      .beads-desktop-panel h2{font-size:16px;font-weight:600}.beads-desktop-panel h3{font-size:13px;font-weight:600}
      .beads-desktop-panel .beads-card{padding:12px;border:1px solid var(--border-weak-base, #8884);border-radius:8px;display:flex;flex-direction:column;gap:8px;overflow-wrap:anywhere}
      .beads-desktop-panel .beads-muted{color:var(--text-weak,#888);font-size:12px}
      .beads-desktop-panel .beads-error{color:var(--text-danger,#e66);white-space:pre-wrap;overflow-wrap:anywhere}
      .beads-desktop-panel .beads-controls{display:flex;flex-wrap:wrap;gap:6px}
      .beads-desktop-panel button{border:1px solid var(--border-weak-base,#8885);border-radius:6px;padding:6px 10px;font:inherit;background:var(--surface-raised-base,#8881);color:inherit;cursor:pointer}
      .beads-desktop-panel button:disabled{opacity:.45;cursor:default}
      .beads-desktop-panel button:focus-visible{outline:2px solid currentColor}
      .beads-desktop-panel pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;margin:0}
    `);
    // This is a normal Solid-owned panel node, not an injection into host DOM.
    const element=(tag,text,className)=>{
      const el=document.createElement(tag);if(text!==undefined)el.textContent=String(text);if(className)el.className=className;return el;
    };
    const card=(title,...nodes)=>{
      const box=element("section",undefined,"beads-card");box.append(element("h3",title),...nodes);return box;
    };
    const render=props=>{
      const root=element("div",undefined,"beads-desktop-panel");
      const button=(label,fn,disabled=false)=>{
        const el=element("button",label);el.type="button";el.disabled=disabled;el.addEventListener("click",fn);return el;
      };
      createEffect(()=>{
        const state=view(), session=props.session, t=targetOf(session);
        const same=!!t&&t.key===state.key;
        const data=same?state.data:null;
        const title=element("h2","Beads");
        const controls=element("div",undefined,"beads-controls");
        controls.append(button("Refresh",()=>void refresh(target),!same||state.loading||state.busy));
        const nodes=[title,controls];
        if(!t)nodes.push(element("p","Open a connected project session.","beads-muted"));
        else if(!data)nodes.push(element("p",state.error||"Loading Beads status…",state.error?"beads-error":"beads-muted"));
        if(data){
          const busy=state.busy, owner=data.ownsRun, mayStart=!armed(data.phase)&&(!data.sessionID||owner||["completed","stopped","inactive"].includes(data.phase));
          if(!data.initialized)controls.append(button("Initialize",()=>void run("beads-init","",session),busy));
          else controls.append(button("Start",()=>void run("beads-start","",session),busy||!!state.error||!mayStart));
          controls.append(button("Pause",()=>void run("beads-pause","",session),busy||!owner||!armed(data.phase)),
            button("Resume",()=>void run("beads-resume","",session),busy||!!state.error||!owner||data.phase!=="paused"),
            button("Stop",()=>void run("beads-stop","",session),busy||!owner||(!armed(data.phase)&&data.phase!=="paused")));
          nodes.push(card("Autopilot",element("p",data.waitingForBackground?"Waiting for background work":data.phase),element("p","Epic: "+(data.epicID??"—")),
            element("p",owner?"This session owns the run":data.sessionID?"Run belongs to another session":"No run in this project","beads-muted"),
            element("p",data.reason??"","beads-muted"),
            ...(data.waitingForBackground?[element("p",data.backgroundJobs?.length?
              data.backgroundJobs.length+" running job(s): "+data.backgroundJobs.map(j=>j.kind).join(", "):
              "Waiting for notification execution to finish","beads-muted")]:[])));
          if(data.currentTask||data.current)nodes.push(card("Current task",element("p",data.currentTask?.title??data.current),
            element("p",data.current+(data.currentTask?.priority!=null?" · P"+data.currentTask.priority:"")+" · "+(data.currentTask?.status??"unknown"),"beads-muted")));
          if(data.progress){
            const p=data.progress;
            const progress=element("progress");progress.max=Math.max(1,p.totalLeaves);progress.value=p.closedLeaves;
            nodes.push(card("Epic progress",element("p",p.closedLeaves+" / "+p.totalLeaves+" leaf tasks closed · "+p.pendingReviews+" parent reviews pending"),progress,
              element("p","Actual: "+duration(p.actualMinutes)+" · known remaining: "+duration(p.remainingKnownMinutes)),
              element("p","ETA: "+date(p.etaAt)),element("p","Deadline: "+date(p.dueAt),"beads-muted"),
              element("p",p.unknownEstimates+" unknown/exhausted estimates · "+p.blocked+" blocked/unavailable","beads-muted"),
              ...(!p.etaAt&&p.conditionalEtaAt?[element("p","Known work only (continuous execution): "+date(p.conditionalEtaAt),"beads-muted")]:[]),
              ...((p.invalidClosedParents??[]).length?[element("p","Invalid closed parents: "+p.invalidClosedParents.join(", "),"beads-error")]:[])));
            const rows=p.rows.map(r=>{
              const label=(r.id===data.current?"● ":"")+"· ".repeat(Math.max(0,Math.min(15,r.depth-1)))+r.title+" ("+r.id+")";
              const history=(r.estimateHistory??[]).map(h=>date(h.at)+" · "+duration(h.minutes)+" · "+h.source+(h.reason?" — "+h.reason:""));
              return card(label,element("p",r.status+(r.branch?" · parent":"")+" · estimate: "+duration(r.estimatedMinutes)+" · actual: "+duration(r.actualMinutes),"beads-muted"),
                element("p","Remaining: "+duration(r.remainingMinutes)+" · ETA: "+date(r.etaAt)+" · deadline: "+date(r.dueAt),"beads-muted"),
                ...(r.lastReport?[element("p","Last report: "+date(r.lastReportAt),"beads-muted"),element("p",r.lastReport)]:[]),
                ...(history.length?[element("p","Estimate history","beads-muted"),element("pre",history.join("\n"))]:[]));
            });
            nodes.push(card("Task hierarchy ("+p.totalItems+")",...rows,...(p.totalItems>rows.length?[element("p","Showing first "+rows.length+" items.","beads-muted")]:[])));
          }
          const qs=data.questions.map(q=>card(q.task+" · "+q.kind,element("p",q.question),
            element("p",q.phase+" · "+q.id,"beads-muted"),
            element("pre",q.kind==="permission"?"@agent approve "+q.id+"\n@agent deny "+q.id:"@agent reply "+q.id+" <answer>")));
          nodes.push(card("Waiting for user ("+data.pendingQuestions+")",...(qs.length?qs:[element("p","No pending questions.","beads-muted")])));
          nodes.push(card("Diagnostics",element("p","Stage: "+(data.stage??"—")),element("p","Last monitor: "+(data.lastPoll??"—")),
            element("p","Monitor interval: "+data.pollIntervalMs+" ms · v"+data.pluginVersion,"beads-muted"),
            element("p","User prompt admissions: "+(data.manualPromptCount??0)+" · last: "+date(data.lastManualPromptAt),"beads-muted"),
            element("p","Cache context diagnostics: "+(data.cacheDiagnostics?"enabled (server log)":"off"),"beads-muted"),
            ...(data.monitorError||data.detailError||data.progressError?[element("p",[data.monitorError,data.detailError,data.progressError].filter(Boolean).join("\n"),"beads-error")]:[])));
        }
        if(same&&state.error&&data)nodes.push(element("p",state.error,"beads-error"));
        if(same&&state.result)nodes.push(card("Last command result",element("pre",state.result)));
        // All issue/comment strings are textContent, never parsed as HTML.
        root.replaceChildren(...nodes);
      });
      return root;
    };
    ctx.add(Panel,{id:"main",region:"side",width:380,
      list:input=>input.open.includes("main")?[{id:"main",title:"Beads"}]:[],
      render});
    ctx.add(MenuItem,()=>({id:"open",menu:"session.panel",title:"Beads",run:()=>open(current())}));
    ctx.add(ComposerPill,{id:"status",show:props=>{
      const t=targetOf(props.session),v=view();
      if(!t||t.key!==v.key||!v.data?.initialized)return;
      const d=v.data;
      return {label:"Beads · "+(d.waitingForBackground?"waiting for background":d.phase)+(d.pendingQuestions?" · "+d.pendingQuestions+" waiting":""),
        tone:d.phase==="paused"||d.phase==="waiting_for_user"?"warning":d.phase==="completed"?"success":undefined,
        run:()=>open(props.session)};
    }});
    for(const [name,title] of commands)ctx.add(Command,{id:name,title:"Beads: "+title,group:"Beads",section:"session",
      slash:{name,arguments:true},run:input=>run(name,input??"")});
    // An explicit unique slash entry remains available if a host resolves a
    // same-name server command before a client command.
    ctx.add(Command,{id:"dashboard",title:"Beads: Open dashboard",group:"Beads",section:"session",
      slash:{name:"beads-dashboard",arguments:true},run:()=>run("beads-status")});
    onCleanup(()=>{disposed=true;stopWatch();target=null;});
  },
});
