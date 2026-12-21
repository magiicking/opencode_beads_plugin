// OpenCode 2.5 TUI: direct command result (no dependency on notice delivery).
import { Plugin } from "@opencode/plugin/tui";
import { BeadsRPC } from "./beads-rpc.js";

const names = ["beads-init","beads-start","beads-pause","beads-resume","beads-stop","beads-status"];
export default Plugin.define({
  id: "beads.autopilot.tui",
  setup(context) {
    const rpc = context.client.rpc(BeadsRPC);
    const locationFor = sessionID => context.data?.session?.get(sessionID)?.location ??
      context.location ?? context.data.location.default();
    const stop = rpc.events.on("notice", event => {
      const location=locationFor(event.data.sessionID);
      // Session/location may be absent from global notices; the payload includes sessionID.
      if (event.location?.directory && location?.directory &&
          event.location.directory.replace(/\\/g,"/").toLowerCase() !== location.directory.replace(/\\/g,"/").toLowerCase()) return;
      context.ui.toast.show({title:"Beads", message:event.data.text, variant:"info", duration:15000, sessionID:event.data.sessionID});
    });
    context.keymap?.layer(()=>({
      priority:100,
      commands:names.map(name=>({
        id:"beads.ui."+name, title:name, group:"Beads", palette:true,
        slash:{name,arguments:true}, bind:false,
        enabled:()=>context.ui.router.current().type==="session",
        async run(input="") {
          const route=context.ui.router.current();
          if(route.type!=="session") return;
          try {
            const text=input.trim().replace(new RegExp("^/"+name+"(?:\\\\s+|$)"),"");
            const result=await rpc.command({name,sessionID:route.sessionID,text},{location:locationFor(route.sessionID)});
            let message=result.text;
            try {message=JSON.stringify(JSON.parse(message),null,2);}catch{}
            await context.ui.dialog.alert({title:"Beads — "+name,message});
          } catch(error) {
            await context.ui.dialog.alert({title:"Beads — error",message:String(error.message??error)});
          }
        },
      })),
    }));
    return stop;
  },
});
