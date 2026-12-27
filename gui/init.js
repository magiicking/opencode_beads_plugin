// OpenCode Desktop Rune contract 1.22 (verified against v2.6.7).
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const RPC = "beads-autopilot";
const commands = [["beads-status","Status and dashboard"],["beads-init","Initialize Beads"],
    ["beads-start","Start autopilot"],["beads-pause","Pause autopilot"],
    ["beads-resume","Resume autopilot"],["beads-stop","Stop autopilot"]];
const armed = phase => ["starting","running","waiting_for_user","waiting_for_tasks"].includes(phase);
const duration = value => value == null ? "—" : value < 60 ? value+" min" : Math.floor(value/60)+"h "+Math.round(value%60)+"m";
const format = value => { try { return JSON.stringify(JSON.parse(value),null,2); } catch { return String(value); } };
const errorText = err => String(err && err.message || err).slice(0,1000);
const sameDirectory = (a,b) => a===b || (typeof a==="string" && typeof b==="string" &&
    /^[a-z]:[\\/]|^\\\\/i.test(a) && /^[a-z]:[\\/]|^\\\\/i.test(b) && a.replace(/\\/g,"/").toLowerCase()===b.replace(/\\/g,"/").toLowerCase());
const targetOf = s => s && s.id && s.serverId && s.directory ? { id:s.id, server:s.serverId, directory:s.directory,
    key:JSON.stringify([s.serverId,s.id,s.directory]) } : null;
function responseText(res) {
    if (!res || !res.ok) throw Error(res && (res.error || res.text || "HTTP "+res.status) || "No RPC response");
    const output=res.json?.output ?? res.json?.data?.output ?? res.json;
    if (!output || typeof output.text !== "string") throw Error("Invalid Beads RPC response");
    return output.text;
}
module.exports = plugin.defineWindow(ctx => {
    const Sessions = ctx.GetService("Sessions"), Server = ctx.GetService("Server"), Layout = ctx.GetService("Layout");
    const Toast = ctx.GetService("Toast"), Dialog = ctx.GetService("Dialog"), I18n = ctx.GetService("I18n");
    const changed = ctx.CreateSignal();
    let target=null, state={}, disposed=false, timer=null, generation=0, connected=true;
    const pending = new Set();
    const routed = () => targetOf(Sessions.Routed());
    const matches = t => !disposed && target===t && !!t && routed()?.key===t.key;
    const patch = (t, fields) => { if(matches(t)){state={...state,...fields};changed.Fire();} };
    const rpc = (t, method, input, timeout) => Server.RpcAsync(RPC,method,input,{server:t.server,directory:t.directory,timeout});
    async function refresh(t=target) {
        if(!matches(t)||!connected||!Server.IsLive()||state.loading||pending.has(t.key))return;
        const attempt=++generation;
        patch(t,{loading:true});
        try {
            const d=JSON.parse(responseText(await rpc(t,"dashboard",{sessionID:t.id},35)));
            if(!d || typeof d.phase!=="string" || !Array.isArray(d.questions))throw Error("Invalid Beads dashboard response");
            if(attempt===generation)patch(t,{data:d,error:null});
        } catch(e) { if(attempt===generation)patch(t,{error:errorText(e)}); }
        finally { if(attempt===generation)patch(t,{loading:false}); }
    }
    function cancelTimer(){if(timer!==null){task.cancel(timer);timer=null;}}
    function schedule(t){
        if(!matches(t)||!connected||!Server.IsLive())return;
        timer=task.delay(15,()=>{timer=null;if(matches(t)){task.spawn(()=>refresh(t));schedule(t);}});
    }
    function attach(next,force=false){
        if(disposed||(!force&&next?.key===target?.key))return;
        generation++;cancelTimer();target=next;
        state={data:null,error:null,loading:false,result:null,busy:!!next&&pending.has(next.key)};changed.Fire();
        if(next&&connected&&Server.IsLive()){task.spawn(()=>refresh(next));schedule(next);}
    }
    function open(t){if(matches(t))Layout.OpenPanel("main",{sessionId:t.id,mode:"select"});}
    async function run(name,input="",t=target){
        if(!matches(t)||!connected||!Server.IsLive()){Toast.Error("Beads","Open a connected project session.");return;}
        if(name==="beads-status"){open(t);await refresh(t);return;}
        if(pending.has(t.key))return;
        // Reserve before opening the prompt so duplicate actions cannot race.
        pending.add(t.key);generation++;patch(t,{busy:true,loading:false,result:null,error:null});
        try {
            if(name==="beads-start"&&!input.trim()){
                input=await Dialog.PromptAsync({title:"Start Beads autopilot",body:"Epic ID, optionally followed by the current in-progress task ID",placeholder:"EPIC [CURRENT]"});
                if(!input||!input.trim()||!matches(t)||!connected)return;
            }
            if(!matches(t)||!connected||!Server.IsLive())return;
            open(t);
            const result=responseText(await rpc(t,"command",{name,sessionID:t.id,text:input.trim()},120));
            if(!disposed){if(matches(t)){patch(t,{result:format(result)});Toast.Success("Beads: "+name,result.slice(0,400));}}
        } catch(e) {
            const message=errorText(e)+". Refresh status before retrying; command outcome may be unknown.";
            if(matches(t)){patch(t,{error:message,result:message});Toast.Error("Beads: command failed",message);}
        } finally {
            pending.delete(t.key);
            if(!disposed&&target?.key===t.key){patch(target,{busy:false});task.spawn(()=>refresh(target));}
        }
    }
    Sessions.RoutedChanged.Connect(()=>{const next=routed();if(next?.server!==target?.server)connected=true;attach(next);});
    Server.Connected.Connect(up=>{connected=up;attach(routed(),true);});
    Server.OnEvent("rpc."+RPC+".notice",{allServers:true}).Connect(event=>{
        const t=target, data=event.data?.sessionID ? event.data : event.data?.data;
        const directory=event.directory ?? event.data?.location?.directory;
        if(!matches(t)||event.serverId!==t.server||data?.sessionID!==t.id||
            (directory&&!sameDirectory(directory,t.directory))||pending.has(t.key))return;
        if(typeof data.text!=="string")return;
        patch(t,{result:format(data.text)});Toast.Info("Beads",data.text.slice(0,400));task.spawn(()=>refresh(t));
    });
    ctx.Disposing.Connect(()=>{disposed=true;generation++;cancelTimer();target=null;});
    const date = value => {const ms=typeof value==="number"?value:Date.parse(value);return Number.isFinite(ms)?I18n.Date(ms,"dateTime"):"—";};
    const txt=(value,color="text-base")=>ui.text(String(value??""),{color,wrap:true,selectable:true});
    const muted=value=>txt(value,"text-weak");
    const error=value=>txt(value,"status-danger");
    const card=(title,rows)=>ui.col({w:"full",pad:12,gap:8,border:"border-weak",radius:8},[ui.text(title,{weight:"semibold",wrap:true}),...rows]);
    function render(view,props){
        const t=target, same=matches(t)&&props.sessionId===t.id&&sameDirectory(props.directory,t.directory);
        const live=Server.IsLive()&&connected;
        return view.Memo("beads-panel",JSON.stringify([t?.key,props.sessionId,props.directory,changed.Version(),live]),()=>{
            const s=same?state:{},d=s.data;
            const button=(label,fn,disabled=false)=>ui.button({text:label,size:"small",disabled,onPress:view.Handler(()=>{if(matches(t))task.spawn(fn);})});
            const control=[button("Refresh",()=>refresh(t),!same||!live||s.loading||s.busy)];
            if(d){
                const owner=d.ownsRun, mayStart=!armed(d.phase)&&(!d.sessionID||owner||["completed","stopped","inactive"].includes(d.phase));
                const unavailable=!live||s.busy;
                control.push(d.initialized?button("Start",()=>run("beads-start","",t),unavailable||!!s.error||!mayStart):button("Initialize",()=>run("beads-init","",t),unavailable));
                control.push(button("Pause",()=>run("beads-pause","",t),unavailable||!owner||!armed(d.phase)),button("Resume",()=>run("beads-resume","",t),unavailable||!!s.error||!owner||d.phase!=="paused"),button("Stop",()=>run("beads-stop","",t),unavailable||!owner||(!armed(d.phase)&&d.phase!=="paused")));
            }
            const rows=[ui.row({gap:6,wrap:true},control)];
            if(!same||!live)rows.push(muted("Open a connected project session."));
            else if(!d&&!s.error)rows.push(muted("Loading Beads status…"));
            if(d){
                const overview=[txt(d.waitingForBackground?"Waiting for background work":d.phase),txt("Epic: "+(d.epicID??"—")),muted(d.ownsRun?"This session owns the run":d.sessionID?"Run belongs to another session":"No run in this project"),muted(d.reason??"")];
                if(d.waitingForBackground)overview.push(muted(d.backgroundJobs?.length?d.backgroundJobs.length+" running job(s): "+d.backgroundJobs.map(j=>j.kind).join(", "):"Waiting for notification execution to finish"));
                rows.push(card("Autopilot",overview));
                if(d.currentTask||d.current)rows.push(card("Current task",[txt(d.currentTask?.title??d.current),muted(d.current+(d.currentTask?.priority!=null?" · P"+d.currentTask.priority:"")+" · "+(d.currentTask?.status??"unknown"))]));
                if(d.progress){
                    const p=d.progress;
                    const progress=[txt(p.closedLeaves+" / "+p.totalLeaves+" leaf tasks closed · "+p.pendingReviews+" parent reviews pending"),ui.progressBar({w:"full",max:Math.max(1,p.totalLeaves),value:p.closedLeaves,tone:"success"}),txt("Actual: "+duration(p.actualMinutes)+" · known remaining: "+duration(p.remainingKnownMinutes)),txt("ETA: "+date(p.etaAt)),muted("Deadline: "+date(p.dueAt)),muted(p.unknownEstimates+" unknown/exhausted estimates · "+p.blocked+" blocked/unavailable")];
                    if(!p.etaAt&&p.conditionalEtaAt)progress.push(muted("Known work only (continuous execution): "+date(p.conditionalEtaAt)));
                    if(p.invalidClosedParents?.length)progress.push(error("Invalid closed parents: "+p.invalidClosedParents.join(", ")));
                    rows.push(card("Epic progress",progress));
                    const tasks=p.rows.map(r=>{
                        const body=[muted(r.status+(r.branch?" · parent":"")+" · estimate: "+duration(r.estimatedMinutes)+" · actual: "+duration(r.actualMinutes)),muted("Remaining: "+duration(r.remainingMinutes)+" · ETA: "+date(r.etaAt)+" · deadline: "+date(r.dueAt))];
                        if(r.lastReport)body.push(muted("Last report: "+date(r.lastReportAt)),txt(r.lastReport));
                        if(r.estimateHistory?.length)body.push(muted("Estimate history"),txt(r.estimateHistory.map(h=>date(h.at)+" · "+duration(h.minutes)+" · "+h.source+(h.reason?" — "+h.reason:"")).join("\n")));
                        return card((r.id===d.current?"● ":"")+"· ".repeat(Math.max(0,Math.min(15,r.depth-1)))+r.title+" ("+r.id+")",body);
                    });
                    if(p.totalItems>tasks.length)tasks.push(muted("Showing first "+tasks.length+" items."));
                    rows.push(card("Task hierarchy ("+p.totalItems+")",tasks));
                }
                rows.push(card("Waiting for user ("+d.pendingQuestions+")",d.questions.length?d.questions.map(q=>card(q.task+" · "+q.kind,[txt(q.question),muted(q.phase+" · "+q.id),txt(q.kind==="permission"?"@agent approve "+q.id+"\n@agent deny "+q.id:"@agent reply "+q.id+" <answer>")])):[muted("No pending questions.")]));
                const diagnostics=[txt("Stage: "+(d.stage??"—")),txt("Last monitor: "+(d.lastPoll??"—")),muted("Monitor interval: "+d.pollIntervalMs+" ms · v"+d.pluginVersion),muted("User prompt admissions: "+(d.manualPromptCount??0)+" · last: "+date(d.lastManualPromptAt)),muted("Cache context diagnostics: "+(d.cacheDiagnostics?"enabled (server log)":"off"))];
                const errors=[d.monitorError,d.detailError,d.progressError].filter(Boolean);if(errors.length)diagnostics.push(error(errors.join("\n")));
                rows.push(card("Diagnostics",diagnostics));
            }
            if(s.error)rows.push(error(s.error));
            if(s.result)rows.push(card("Last command result",[txt(s.result)]));
            return ui.col({w:"full",h:"full",scrollY:true,pad:12,gap:12},rows);
        });
    }
    ctx.AddPanel({id:"main",title:"Beads",description:"Autopilot and issue progress",width:380,render});
    ctx.AddComposerPill({id:"status",show:props=>{
        changed.Version();const t=target,d=state.data;
        if(!matches(t)||props.sessionId!==t.id||!sameDirectory(props.directory,t.directory)||!d?.initialized)return null;
        return {label:"Beads · "+(d.waitingForBackground?"waiting for background":d.phase)+(d.pendingQuestions?" · "+d.pendingQuestions+" waiting":""),tone:d.phase==="paused"||d.phase==="waiting_for_user"?"warning":d.phase==="completed"?"success":undefined};
    },run:()=>open(target)});
    for(const [name,title] of commands)ctx.AddCommand({id:name,title:"Beads: "+title,section:"session",requiresSession:true,slash:{name,arguments:true},run:input=>task.spawn(()=>run(name,input??""))});
    ctx.AddCommand({id:"dashboard",title:"Beads: Open dashboard",section:"session",requiresSession:true,slash:{name:"beads-dashboard"},run:()=>task.spawn(()=>run("beads-status"))});
    attach(routed());
});
