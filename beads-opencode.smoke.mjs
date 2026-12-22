import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeBd, inspectEpic, assertDescendantsClosed } from "./beads-autopilot.js";

const root = await mkdtemp(join(process.env.OPENCODE_SMOKE_TMP ?? tmpdir(), "beads-live-"));
const directory = join(root, "project");
const plugin = join(directory, "plugin");
const bd = makeBd(directory, process.env.BEADS_SMOKE_BIN ?? "bd");
const tasks = [], closed = [];
let server, exited, logs = "", serverError, modelError, epicID;

const model = createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const last = body.messages.at(-1);
    let delta = { content: "Smoke test turn finished." }, finish = "stop";
    const serializedLast = JSON.stringify(last);
    if (last.role === "user" && serializedLast.includes("Start autopilot for ")) {
      assert.ok(epicID);
      delta = { tool_calls: [{ index: 0, id: "call_start", type: "function",
        function: { name: "beads_start", arguments: JSON.stringify({ epic_id: epicID }) } }] };
      finish = "tool_calls";
    } else if (serializedLast.includes("Beads autopilot: execute task ")) {
      const task = tasks[closed.length];
      assert.ok(task);
      assert.ok(serializedLast.includes("execute task " + task.id + "."));
      assert.equal(body.tools.filter(tool => tool.function?.name.startsWith("beads_")).length, 23);
      delta = { tool_calls: [{ index: 0, id: "call_" + task.id, type: "function",
        function: { name: "beads_close", arguments: JSON.stringify({ id: task.id, reason: "Smoke test" }) } }] };
      finish = "tool_calls";
    } else if (last.role === "tool") {
      if (serializedLast.includes("\\\"phase\\\":\\\"running\\\"")) {
        assert.equal((await bd.get(tasks[0].id)).status, "in_progress");
        delta = { content: "Autopilot started." };
      } else {
        const task = tasks[closed.length];
        assert.match(serializedLast, /closed/);
        assert.equal((await bd.get(task.id)).status, "closed");
        closed.push(task.id);
      }
    }
    const event = (delta, finish_reason) => "data: " + JSON.stringify({
      id: "chatcmpl-smoke", object: "chat.completion.chunk", created: 1, model: "test",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(event({ role: "assistant", ...delta }, null) + event({}, finish) + "data: [DONE]\n\n");
  } catch (error) {
    modelError = error;
    res.writeHead(400).end(String(error));
  }
});

try {
  await mkdir(plugin, { recursive: true });
  for (const file of ["package.json", "beads-autopilot.js", "beads-rpc.js", "beads-tui.js", "beads-desktop.cjs"])
    await cp(new URL(file, import.meta.url), join(plugin, file));
  execFileSync("git", ["init", "--quiet"], { cwd: directory });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  await writeFile(join(directory, "opencode.json"), JSON.stringify({
    plugins: ["./plugin"], model: "smoke/test",
    providers: { smoke: { name: "Smoke", package: "@opencode/ai/providers/openai-compatible",
      env: ["BEADS_SMOKE_KEY"], settings: { baseURL: `http://127.0.0.1:${model.address().port}/v1` },
      models: { test: { capabilities: { tools: true }, limit: { context: 65536, output: 2048 } } } } },
  }));
  const env = { ...process.env, BEADS_SMOKE_KEY: "local-test" };
  for (const key of Object.keys(env)) if (key.startsWith("OPENCODE_")) delete env[key];
  for (const name of ["CONFIG", "DATA", "STATE", "CACHE"]) env[`XDG_${name}_HOME`] = join(root, name.toLowerCase());
  server = spawn(process.env.OPENCODE_SMOKE_BIN ?? "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], { cwd: directory, env, windowsHide: true });
  exited = once(server, "exit");
  void exited.catch(error => { serverError = error; });
  server.stdout.on("data", chunk => { logs += chunk; });
  server.stderr.on("data", chunk => { logs += chunk; });

  async function until(fn, description, milliseconds = 25_000) {
    const deadline = Date.now() + milliseconds;
    while (Date.now() < deadline) {
      if (modelError) throw modelError;
      if (serverError) throw serverError;
      if (server.exitCode !== null) throw new Error("OpenCode exited: " + server.exitCode);
      const result = await fn();
      if (result) return result;
      await sleep(100);
    }
    throw new Error("Timed out: " + description);
  }
  const { url, password } = await until(() => {
    const url = logs.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    const password = logs.match(/server password (\S+)/)?.[1];
    return url && password && { url, password };
  }, "OpenCode startup");
  async function api(path, body) {
    const response = await fetch(url + path, {
      signal: AbortSignal.timeout(45_000),
      headers: { "content-type": "application/json",
        authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.ok(response.ok, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : null;
  }
  const location = { directory };
  const { data: session } = await api("/api/session", { location, title: "Beads smoke" });
  const path = "/api/session/" + session.id;
  const command = (name, text = "") => api(path + "/command", { name, text });
  const status = async () => {
    const response = await api("/api/rpc/beads-autopilot/status?location[directory]=" + encodeURIComponent(directory), {input:{}});
    return JSON.parse(response.output.text);
  };
  const dashboard = async () => {
    const response = await api("/api/rpc/beads-autopilot/dashboard?location[directory]=" + encodeURIComponent(directory), {input:{sessionID:session.id}});
    return JSON.parse(response.output.text);
  };
  await command("beads-status");
  assert.equal((await dashboard()).phase,"inactive");
  assert.equal((await dashboard()).pluginVersion,"0.6.0");
  const enabled = await api("/api/plugin?location[directory]=" + encodeURIComponent(directory));
  assert.ok(enabled.data.some(item => item.id === "beads.autopilot"), JSON.stringify(enabled));
  assert.equal((await status()).initialized, false);
  await command("beads-init");
  assert.equal((await status()).initialized, true);
  await command("beads-init");
  assert.equal((await status()).initialized, true);

  const epic = await bd.create("Smoke epic", "Verify nested tasks and parent review", "epic");
  epicID = epic.id;
  const parent=await bd.create("Parent", "Smoke test", "task", epic.id,undefined,30);
  const leaf=await bd.create("Nested leaf", "Smoke test", "task", parent.id,undefined,10);
  const second=await bd.create("Second", "Smoke test", "task", epic.id,undefined,20);
  tasks.push(leaf,parent,second);
  await bd.update(leaf.id,{priority:0,estimate:15});
  await bd.update(parent.id,{priority:1});
  await bd.update(second.id,{priority:2});
  assert.equal((await bd.get(leaf.id)).estimated_minutes,15);
  assert.deepEqual((await inspectEpic(bd,epic.id)).ready.map(x=>x.id),[leaf.id,second.id]);
  await assert.rejects(assertDescendantsClosed(bd,parent.id),/unfinished descendants/);
  const report=await bd.comment(leaf.id,"[beads-agent report] Smoke report");
  assert.ok((await bd.comments(leaf.id)).some(c=>String(c.id)===String(report.id)));
  // Real CLI compatibility for comments, labels, guarded assignment/state changes.
  const probe=await bd.create("Waiting protocol probe","Not part of autopilot epic","task");
  await bd.claim(probe.id);
  const assigned=await bd.get(probe.id);
  const question=await bd.comment(probe.id,"[beads-agent question smoke] Which setting?");
  assert.ok((await bd.comments(probe.id)).some(c=>String(c.id)===String(question.id)));
  await bd.setWaiting(probe.id,"blocked",assigned.assignee);
  const waiting=await bd.get(probe.id);
  assert.equal(waiting.status,"blocked");assert.ok(!waiting.assignee);assert.ok(waiting.labels.includes("waiting-for-user"));
  await bd.resolveWaiting(probe.id,"blocked",true);
  assert.equal((await bd.get(probe.id)).status,"open");
  await bd.close(probe.id,"Protocol probe completed");
  await api(path + "/prompt", { text: "Start autopilot for " + epic.id });
  await until(async () => (await status()).phase === "completed", "autopilot completion");
  assert.deepEqual(closed, tasks.map(task => task.id));
  assert.equal((await bd.get(epic.id)).status, "open");
  await command("beads-status");
  assert.equal((await status()).phase, "completed");
  const finalDashboard=await dashboard();
  assert.equal(finalDashboard.phase,"completed");
  assert.equal(finalDashboard.progress.closedLeaves,2);
  assert.equal(finalDashboard.progress.totalLeaves,2);
  assert.equal(finalDashboard.progress.pendingReviews,0);
  console.log("OpenCode: plugin loaded, Beads initialized twice, model started autopilot via beads_start, nested leaf, parent review and sibling closed in one session, epic left open.");
} catch (error) {
  console.error(logs.replace(/server password \S+/g, "server password [redacted]")
    .split("\n").filter(line => !line.includes("watcher ")).slice(-30).join("\n"));
  throw error;
} finally {
  server?.kill();
  await exited?.catch(() => {});
  model.closeAllConnections();
  await new Promise(resolve => model.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
