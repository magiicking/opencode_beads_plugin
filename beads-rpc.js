// The host resolves @opencode/plugin/rpc at runtime (OpenCode V2).
import { Rpc } from "@opencode/plugin/rpc";
export const BeadsRPC = Rpc.define({
  id: "beads-autopilot",
  methods: {
    command:{
      input:{type:"object",properties:{name:{type:"string"},sessionID:{type:"string"},text:{type:"string"}},required:["name","sessionID","text"],additionalProperties:false},
      output:{type:"object",properties:{text:{type:"string"}},required:["text"],additionalProperties:false},
    },
    dashboard:{
      input:{type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:false},
      output:{type:"object",properties:{text:{type:"string"}},required:["text"],additionalProperties:false},
    },
    status:{
      input:{type:"object",additionalProperties:false},
      output:{type:"object",properties:{text:{type:"string"}},required:["text"],additionalProperties:false},
    },
  },
  events: {
    notice: {
      schema: {
        type: "object",
        properties: { sessionID: {type:"string"}, text: {type:"string"} },
        required: ["sessionID","text"], additionalProperties: false,
      },
    },
  },
});

// Read-only compatibility with the native Goal RPC in OpenCode v2.5.0
// (packages/schema/src/goal.ts). No Goal data is changed by Beads.
export const NativeGoalRPC = Rpc.define({
  id:"opencode.goal",
  methods:{
    get:{
      input:{type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:false},
      output:{anyOf:[{type:"null"},{type:"object",properties:{status:{type:"string"}},required:["status"],additionalProperties:true}]},
    },
  },
  events:{},
});
