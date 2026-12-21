// Separate TUI part: a server command returns void, not visible text.
import { Plugin } from "@opencode/plugin/tui";
import { BeadsRPC } from "./beads-rpc.js";

export default Plugin.define({
  id: "beads.autopilot.tui",
  setup(context) {
    const rpc = context.client.rpc(BeadsRPC);
    return rpc.events.on("notice", event => {
      // Remote clients receive notices from every location. Only display
      // messages for the current location.
      const location = context.location ?? context.data.location.default();
      if (event.location?.directory !== location.directory) return;
      context.ui.toast.show({title:"Beads", message:event.data.text, variant:"info", duration:15000, sessionID:event.data.sessionID});
    });
  },
});
