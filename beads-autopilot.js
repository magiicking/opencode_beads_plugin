// OpenCode V2 integration. Beads owns issue state; the plugin owns only its run cursor.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const allowedTypes = new Set(["task", "bug", "feature", "chore", "story", "spike"]);
const terminal = issue => issue.status === "closed";
const brief = issue => ({
  id: issue.id, title: issue.title, status: issue.status,
  priority: issue.priority, type: issue.issue_type ?? issue.type,
  assignee: issue.assignee || null,
});
const typeOf = issue => issue.issue_type ?? issue.type;
const idOf = value => {
  if (typeof value !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u.test(value))
    throw new Error("Invalid Beads ID");
  return value;
};
const positive = (value, fallback, max) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error("Invalid positive integer setting");
  return value;
};
const textOf = (value, name, max = 8000) => {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0"))
    throw new Error("Invalid " + name);
  return value;
};
const rows = value => {
  if (!Array.isArray(value)) throw new Error("Expected an array from bd --json");
  const seen = new Set();
  for (const issue of value) {
    if (!issue || typeof issue.status !== "string" || typeof typeOf(issue) !== "string")
      throw new Error("Invalid Beads issue object");
    idOf(issue.id);
    if (seen.has(issue.id)) throw new Error("Duplicate issue ID: " + issue.id);
    seen.add(issue.id);
  }
  return value;
};
const samePath = (a, b) => typeof a === "string" && typeof b === "string" &&
  (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

export function makeBd(directory, executable = "bd", timeout = 30_000, requireWorkspace = false) {
  const initialized = () => existsSync(join(directory, ".beads"));
  let initializing = null;
  async function invoke(args, signal) {
    // No shell interpolation; text values and IDs are individual argv entries.
    try {
      const { stdout } = await exec(executable, args, {
        cwd: directory, timeout, signal, windowsHide: true,
        encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (error) {
      if (error.code === "ENOENT")
        throw new Error("Beads executable not found: " + executable +
          ". Install bd and make it available in the OpenCode server PATH.");
      throw error;
    }
  }
  async function raw(args, signal) {
    signal?.throwIfAborted();
    if (initializing) await initializing;
    signal?.throwIfAborted();
    if (requireWorkspace && !initialized())
      throw new Error("Beads is not initialized in this project. Run /beads-init or call beads_init first.");
    return invoke(args, signal);
  }
  async function initialize(signal) {
    signal?.throwIfAborted();
    if (!initializing) {
      // Only explicit initialization can create a workspace. Never overwrite an
      // existing .beads directory, even if its database is incomplete.
      initializing = (async () => {
        if (!existsSync(join(directory, ".git")))
          throw new Error("Beads initialization requires the Git repository root (.git directory or worktree file).");
        const alreadyInitialized = initialized();
        if (!alreadyInitialized) {
          await invoke(["init", "--quiet", "--skip-hooks", "--skip-agents"], signal);
          if (!initialized()) throw new Error("bd init did not create .beads in this project.");
        }
        // Verify the store, not merely the existence of its directory.
        let status;
        try { status = JSON.parse(await invoke(["status", "--json"], signal)); }
        catch (error) { throw new Error("Beads workspace verification failed: " + error.message +
          ". Inspect bd status / bd doctor; initialization will not overwrite .beads."); }
        if (!status || typeof status !== "object")
          throw new Error("Unexpected bd status JSON; inspect the workspace manually.");
        return { initialized: true, alreadyInitialized, directory };
      })().finally(() => { initializing = null; });
    }
    const result = await initializing;
    signal?.throwIfAborted();
    return result;
  }
  async function json(args, signal) {
    const output = await raw([...args, "--json"], signal);
    try { return JSON.parse(output); }
    catch { throw new Error("Invalid JSON from bd " + args[0]); }
  }
  return {
    raw, json, initialize, initialized,
    async get(id, signal) {
      const result = await json(["show", idOf(id)], signal);
      const issues = rows(Array.isArray(result) ? result : [result]);
      if (issues.length !== 1 || issues[0].id !== id) throw new Error("Unexpected bd show result");
      return issues[0];
    },
    async children(id, signal) {
      return rows((await json(["list", "--parent", idOf(id), "--status", "all", "--limit", "0"], signal)) ?? []);
    },
    async ready(id, signal) {
      return rows((await json(["ready", "--parent", idOf(id), "--limit", "0", "--unassigned"], signal)) ?? []);
    },
    async claim(id, signal) { await json(["update", idOf(id), "--claim"], signal); },
    async close(id, reason, signal) { await json(["close", idOf(id), "--reason=" + textOf(reason, "reason")], signal); },
    async block(id, reason, signal) {
      await json(["update", idOf(id), "--status", "blocked", "--append-notes=" + textOf(reason, "reason")], signal);
    },
    async note(id, note, signal) { await json(["update", idOf(id), "--append-notes=" + textOf(note, "note")], signal); },
    async create(title, description, type, parent, signal) {
      const args = ["create", "--title=" + textOf(title, "title", 500),
        "--description=" + textOf(description, "description"), "--type", type];
      if (parent) args.push("--parent", idOf(parent));
      const result = await json(args, signal);
      const issue = rows(Array.isArray(result) ? result : [result])[0];
      if (!issue) throw new Error("Missing created issue");
      return brief(issue);
    },
    async depend(id, blocker, signal) {
      await json(["dep", "add", idOf(id), idOf(blocker), "--type", "blocks"], signal);
    },
  };
}

// The tree is queried locally, never injected into the model. Only nested epics are traversed.
// A ready candidate must also be a member of the independently queried epic tree.
export async function inspectEpic(bd, epicID, signal) {
  const epic = await bd.get(epicID, signal);
  if (typeOf(epic) !== "epic") throw new Error("Not an epic: " + epicID);
  const items = new Map(), runnable = new Set(), visited = new Set();
  async function visit(parent, openAncestors) {
    if (visited.has(parent)) throw new Error("Cycle/duplicate epic: " + parent);
    if (visited.size >= 1000) throw new Error("Too many nested epics");
    visited.add(parent);
    for (const item of await bd.children(parent, signal)) {
      if (item.id === epicID || items.has(item.id)) throw new Error("Invalid epic tree: " + item.id);
      items.set(item.id, item);
      if (typeOf(item) === "epic") {
        await visit(item.id, openAncestors && !terminal(item) && !["blocked", "deferred"].includes(item.status));
      } else if (openAncestors && allowedTypes.has(typeOf(item))) {
        runnable.add(item.id);
      }
    }
  }
  await visit(epicID, !terminal(epic) && !["blocked", "deferred"].includes(epic.status));
  const pending = [...items.values()].filter(i => typeOf(i) !== "epic" && !terminal(i));
  const ready = terminal(epic) ? [] : (await bd.ready(epicID, signal))
    .filter(i => runnable.has(i.id) && items.get(i.id)?.status === "open" &&
      i.status === "open" && !i.assignee && !items.get(i.id)?.assignee)
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99) ||
      (a.created_at ?? "").localeCompare(b.created_at ?? "") ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { epic, items, runnable, pending, ready };
}

export function createAutopilot({ bd, storage, session, directory, maxTurns = 100, maxAttempts = 3, waitTimeoutMs = 3_600_000, log = console, notify, verifyNoGoal = async () => {} }) {
  // A single active run per location. Restart is fail-safe: explicitly resume, never wake on load.
  const key = "run:" + directory;
  let state = null, revision = 0, busy = false, disposed = false, pendingDispatch = false, timer = null;
  let saveChain = Promise.resolve();
  let activeAbort = null, awaitingTurn = false, inboxID = null, delivered = false, admissionEvents = null;
  let lastEventSeq = -1;
  const eventIDs = new Set();
  const snapshot = () => ({ ...(state ?? {phase:"inactive"}), waitTimeoutMs });
  const active = () => ["starting", "running"].includes(state?.phase);
  const trace = (event, extra = {}) => log.info?.("[Beads] " + JSON.stringify({
    event, phase:state?.phase ?? "inactive", stage:state?.stage ?? null,
    sessionID:state?.sessionID ?? null, epicID:state?.epicID ?? null,
    current:state?.current ?? null, ...extra,
  }));
  function stage(value) { if (state) state.stage = value; trace(value); }
  function save() {
    const value = snapshot();
    const write = saveChain.catch(() => {}).then(() => storage.set(key, value));
    saveChain = write;
    return write;
  }
  async function report(sessionID, text) {
    log.info?.("[Beads] " + text);
    if (notify) {
      try { await notify(sessionID, text); return; }
      catch (error) { log.error("[Beads] notification failed: " + error.message); }
    }
    // Older hosts/manual single-file installs retain the non-resuming fallback.
    try { await session.synthetic({ sessionID, text: "[Beads] " + text, description: "Beads: " + text, resume: false }); }
    catch (error) { log.error("[Beads] " + error.message); }
  }
  function invalidate() {
    revision++;
    pendingDispatch = false;
    awaitingTurn = false; inboxID = null; delivered = false; admissionEvents = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    activeAbort?.abort();
  }
  async function pause(reason, phase = "paused", notify = true) {
    if (!state) return;
    invalidate();
    state.phase = phase;
    state.reason = reason;
    stage(phase);
    const owner = state.sessionID;
    await save();
    if (notify) await report(owner, reason);
  }
  async function init() {
    const stored = await storage.get(key);
    if (stored?.sessionID && stored?.epicID && stored.phase !== "stopped") {
      idOf(stored.epicID);
      if (stored.current) idOf(stored.current);
      state = { ...stored, phase: "paused", stage: "paused", reason: "OpenCode restarted; run /beads-resume explicitly." };
      await save();
    }
  }
  async function verifySession(sessionID) {
    const info = await session.get({ sessionID });
    if (info.parentID || !samePath(info.location?.directory, directory))
      throw new Error("Autopilot requires a root session in this project directory");
  }
  async function selectTask(controller, alive, existingView) {
      stage("selecting");
      const view = existingView ?? await inspectEpic(bd, state.epicID, controller.signal);
      if (!alive()) return;
      if (terminal(view.epic)) {
        await pause(view.pending.length ? "Epic is closed but still has unfinished children." : "Epic is closed.", view.pending.length ? "paused" : "completed");
        return;
      }
      if (!view.pending.length) {
        const hasWork = [...view.items.values()].some(i => typeOf(i) !== "epic");
        await pause(hasWork ? "All work items are closed. Review and close the epic manually." :
          "Epic contains no work items. Add tasks or review manually.", hasWork ? "completed" : "paused");
        return;
      }
      if (state.turns >= maxTurns) { await pause("Turn limit reached; review and resume explicitly."); return; }
      let next = state.current ? view.items.get(state.current) : null;
      if (next && terminal(next)) {
        next = null; state.current = null; state.currentAssignee = null; state.attempts = 0;
      }
      if (state.current && (!next || !view.runnable.has(state.current))) {
        await pause("Current task was removed from the executable epic scope; review manually.");
        return;
      }
      if (next && next.status !== "in_progress") {
        await pause("Current task " + next.id + " has status " + next.status + "; review manually.");
        return;
      }
      if (next && (state.currentAssignee === undefined ||
          (next.assignee || null) !== state.currentAssignee)) {
        await pause("Current task assignment changed or is unknown; select it explicitly with /beads-start EPIC CURRENT.");
        return;
      }
      if (next && state.attempts >= maxAttempts) {
        await pause("Task " + next.id + " did not close after " + maxAttempts + " continuation turns.");
        return;
      }
      if (!next) {
        next = view.ready[0];
        if (!next) { await pause("No ready, unassigned tasks; " + view.pending.length + " unfinished. Check blockers or assignees."); return; }
        // Persist intent before claiming, so a crash does not silently lose the current ID.
        state.current = next.id; delete state.currentAssignee; state.attempts = 0;
        await save();
        if (!alive()) return;
        await bd.claim(next.id, controller.signal);
        if (!alive()) return;
        const checked = await bd.get(next.id, controller.signal);
        if (!alive()) return;
        if (checked.status !== "in_progress" || !checked.assignee)
          throw new Error("Claim did not produce an assigned in-progress task");
        state.currentAssignee = checked.assignee;
        trace("claimed", {task:next.id});
      }
      await save();
      if (!alive()) return;
      return next;
  }
  async function dispatch() {
    if (!state || state.phase !== "running" || disposed) return;
    if (busy) { pendingDispatch = true; return; }
    pendingDispatch = false;
    busy = true;
    const token = revision, owner = state.sessionID;
    const controller = new AbortController();
    activeAbort = controller;
    const alive = () => !disposed && revision === token && state?.phase === "running";
    try {
      // Decoupled from the event consumer to avoid re-entrant OpenCode API deadlocks.
      stage("waiting_for_idle");
      await verifyNoGoal(owner);
      if (!alive()) return;
      const timeout = AbortSignal.timeout(waitTimeoutMs);
      try {
        await session.wait({ sessionID: owner }, { signal: AbortSignal.any([controller.signal, timeout]) });
      } catch (error) {
        if (timeout.aborted && alive()) throw new Error("Session wait timed out after " + waitTimeoutMs + " ms; use /beads-resume when idle.");
        throw error;
      }
      if (!alive()) return;
      await verifyNoGoal(owner);
      if (!alive()) return;
      const next = await selectTask(controller, alive);
      if (!next || !alive()) return;
      state.turns++; state.attempts++;
      await save();
      if (!alive()) return;
      // Only a short task-ID prompt. No system-prompt rewrite, no new session, no verifier LLM.
      stage("dispatching");
      awaitingTurn = true; inboxID = null; delivered = false; admissionEvents = [];
      const admitted = await session.synthetic({
        sessionID: owner,
        text: "Beads autopilot: execute task " + next.id +
          ". Read it with beads_get. Implement and verify its acceptance criteria. " +
          "Use beads_close only after verification, beads_note for progress, or beads_block if blocked. " +
          "Work only on this task; return when done or blocked.",
        delivery: "queue", resume: true,
      }, { signal: controller.signal });
      if (!alive()) return;
      if (typeof admitted?.id !== "string") throw new Error("OpenCode did not return a synthetic inbox ID");
      inboxID = admitted.id;
      const buffered = admissionEvents; admissionEvents = null;
      stage("awaiting_delivery");
      for (const event of buffered) onEvent(event);
    } catch (error) {
      if (alive()) await pause("Autopilot error: " + String(error.message ?? error).slice(0, 400));
    } finally {
      if (activeAbort === controller) activeAbort = null;
      busy = false;
      if (pendingDispatch) schedule();
    }
  }
  function schedule() {
    // A macrotask, not an awaited API call in the event stream callback.
    if (disposed || state?.phase !== "running") return;
    pendingDispatch = true;
    if (busy || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (pendingDispatch) void dispatch().catch(error => log.error("[Beads] " + error.message));
    }, 0);
  }
  async function start(sessionID, epicID, current = null) {
    if (disposed || busy || active()) throw new Error("Autopilot already running; pause first.");
    await verifySession(sessionID);
    await verifyNoGoal(sessionID);
    if (disposed || busy || active()) throw new Error("Autopilot already running; pause first.");
    const view = await inspectEpic(bd, idOf(epicID));
    if (terminal(view.epic)) throw new Error("Epic is closed");
    if (current) {
      const issue = view.items.get(idOf(current));
      if (!issue || !view.runnable.has(current) || issue.status !== "in_progress")
        throw new Error("Explicit current task must be an in-progress child of this epic");
    }
    if (disposed || busy || active()) throw new Error("Autopilot already running; pause first.");
    invalidate(); lastEventSeq = -1; eventIDs.clear();
    state = { sessionID, epicID, current, currentAssignee: current ? (view.items.get(current).assignee || null) : null,
      phase: "starting", stage: "selecting", turns: 0, attempts: 0, reason: null };
    await prepareInitial(view);

  }
  // Claim and verify before returning from beads_start, including when invoked
  // inside a model turn. Never wait for that same turn inside the tool.
  async function prepareInitial(view) {
    const token = revision, controller = new AbortController();
    busy = true; activeAbort = controller;
    const alive = () => !disposed && revision === token && active();
    try {
      await save();
      if (!alive()) return;
      const next = await selectTask(controller, alive, view);
      if (!next || !alive()) return;
      state.phase = "running"; stage("waiting_for_idle");
      await save();
      if (alive()) schedule();
    } catch (error) {
      if (alive()) await pause("Autopilot start error: " + String(error.message ?? error).slice(0, 400));
      throw error;
    } finally {
      if (activeAbort === controller) activeAbort = null;
      busy = false;
      if (pendingDispatch) schedule();
    }
  }
  async function resume(sessionID) {
    if (!state || state.sessionID !== sessionID || state.phase !== "paused")
      throw new Error("No paused run for this session; use /beads-start EPIC [CURRENT]");
    if (busy) throw new Error("Previous continuation is still unwinding; retry shortly");
    const previousState = state, previousRevision = revision;
    await verifySession(sessionID);
    await verifyNoGoal(sessionID);
    if (disposed || busy || state !== previousState || revision !== previousRevision || state.phase !== "paused")
      throw new Error("Run changed; retry explicitly");
    invalidate();
    state.phase = "starting"; state.reason = null; state.turns = 0; state.attempts = 0;
    // A task blocked by the model is not silently reopened. Explicitly unblock it
    // and restart with the epic if you want to move on.
    await prepareInitial();
  }
  function onEvent(event) {
    if (!state || event.data?.sessionID !== state.sessionID || !active()) return;
    if (["session.execution.interrupted", "session.execution.failed", "session.archived", "session.deleted", "session.moved"].includes(event.type)) {
      // Invalidate synchronously, report/save outside the event callback.
      const reason = "Autopilot paused: " + event.type;
      void pause(reason, "paused", !["session.deleted", "session.archived", "session.moved"].includes(event.type)).catch(error => log.error(error));
      return;
    }
    if (event.type.startsWith("session.execution.")) trace(event.type, {id:event.id ?? null});
    if (!awaitingTurn) return;
    if (admissionEvents && ["session.inbox.delivered", "session.execution.succeeded"].includes(event.type)) {
      if (admissionEvents.length < 2048) admissionEvents.push(event);
      return;
    }
    if (event.type === "session.inbox.delivered" && event.data.inboxID === inboxID) {
      delivered = true; stage("awaiting_execution"); return;
    }
    if (event.type === "session.execution.succeeded" && delivered && event.id && !eventIDs.has(event.id)) {
      const seq = event.durable?.seq;
      if (Number.isInteger(seq)) {
        if (seq <= lastEventSeq) return;
        lastEventSeq = seq;
      }
      eventIDs.add(event.id);
      awaitingTurn = false; inboxID = null; delivered = false;
      if (eventIDs.size > 2048) eventIDs.delete(eventIDs.values().next().value);
      schedule();
    }
  }
  return {
    init, start, resume, onEvent, snapshot, dispatch,
    async commandPause(sessionID, stop = false) {
      if (!state || state.sessionID !== sessionID) throw new Error("No run for this session");
      await pause(stop ? "Autopilot stopped." : "Autopilot paused.", stop ? "stopped" : "paused");
    },
    async manualPrompt(sessionID) {
      if (active() && state.sessionID === sessionID)
        await pause("Manual prompt received; autopilot paused.", "paused", false);
    },
    assertMutable(id, sessionID) {
      idOf(id);
      if (active() && (state.phase !== "running" || sessionID !== state.sessionID || id !== state.current || state.currentAssignee === undefined))
        throw new Error("Autopilot can modify only its current task from its owning session");
      return id;
    },
    async claim(id, sessionID, signal) {
      idOf(id);
      this.assertMutable(id, sessionID);
      if (active()) {
        const issue = await bd.get(id, signal);
        this.assertMutable(id, sessionID);
        if (issue.status !== "in_progress" || (issue.assignee || null) !== state.currentAssignee)
          throw new Error("Current task assignment changed; pause and review the run.");
        return {id,status:"in_progress",alreadyClaimed:true};
      }
      await bd.claim(id,signal);
      return {id,status:"in_progress"};
    },
    assertPlanning(sessionID, parent) {
      if (active() &&
          (sessionID !== state.sessionID || parent !== state.epicID))
        throw new Error("During autopilot only new tasks directly under the active epic may be created");
    },
    report,
    async eventFailure(error) {
      if (active()) await pause("Event stream ended: " + String(error.message ?? error).slice(0,200), "paused", false);
      disposed = true; invalidate();
    },
    dispose() { disposed = true; invalidate(); },
  };
}

const string = { type: "string" };
function definition(name, description, properties, required, execute) {
  return {
    name, description, options: {codemode:false}, input: {type:"object", properties, required, additionalProperties:false},
    async execute(args, context) {
      const result = await execute(args, context);
      return { content: typeof result === "string" ? result : JSON.stringify(result) };
    },
  };
}

// Exact names from the third-party Goal plugin; no generic "goal" wildcard.
export const goalToolIDs = ["get_goal", "get_goal_history", "list_all_goals", "create_goal",
  "set_goal", "update_goal_objective", "update_goal_status", "update_goal", "stop_goal",
  "replace_goal", "update_goal_plan", "clear_goal"];
export function filterGoalTools(event, run, mode, ids, initialized) {
  const ownsRun = ["starting","running"].includes(run.phase) && event.sessionID === run.sessionID;
  if (mode === "off" || (mode === "active" ? !ownsRun : !initialized)) return;
  for (const id of ids) delete event.tools[id];
  event.system.push({type:"text",text:"Beads is the sole task tracker. Do not maintain a parallel Goal plan or use Goal tools." +
    (ownsRun && run.current ? " Current Beads task: " + run.current + ". Read it with beads_get; it is already claimed. Work only on it and record the result using Beads." : "")});
}

// Public OpenCode V2 plugin API; no npm dependency is required for this JS entrypoint.
export default {
  id: "beads.autopilot",
  async setup(ctx) {
    const directory = ctx.location.directory;
    const bd = makeBd(directory, ctx.options?.bdPath ?? "bd",
      positive(ctx.options?.timeoutMs, 30_000, 300_000), true);
    const goalMode = ctx.options?.goalTools ?? "active";
    if (!["active","project","off"].includes(goalMode)) throw new Error("Invalid goalTools: use active, project or off");
    const extraGoalTools = ctx.options?.extraGoalTools ?? [];
    if (!Array.isArray(extraGoalTools) || extraGoalTools.some(id => typeof id !== "string" || !id || id.startsWith("beads_")))
      throw new Error("extraGoalTools must be an array of non-Beads tool IDs");
    const goalIDs = [...new Set([...goalToolIDs, ...extraGoalTools])];
    let notify, verifyNoGoal, status;
    if (ctx.rpc?.register) {
      try {
        const { BeadsRPC, NativeGoalRPC } = await import("./beads-rpc.js");
        const registration = await ctx.rpc.register(BeadsRPC, {status:async () => ({text:JSON.stringify(status())})});
        notify = (sessionID, text) => registration.events.emit("notice", {sessionID,text});
        if (typeof ctx.rpc === "function" && goalMode !== "off") {
          verifyNoGoal = async sessionID => {
            let goal;
            try { goal = await ctx.rpc(NativeGoalRPC).get({sessionID}); }
            catch (error) {
              // No native goal RPC on hosts before 2.2.1 or when disabled.
              console.warn("[Beads] Native Goal status unavailable:", error.message);
              return;
            }
            if (goal?.status === "active")
              throw new Error("Native OpenCode Goal is active. Run /goal pause or /goal clear before Beads autopilot.");
          };
        }
      } catch (error) { console.warn("[Beads] RPC unavailable; using log/synthetic fallback:", error.message); }
    }
    const pilot = createAutopilot({ bd, storage:ctx.storage, session:ctx.session, directory,
      maxTurns:positive(ctx.options?.maxTurns, 100, 10000),
      maxAttempts:positive(ctx.options?.maxAttempts, 3, 100),
      waitTimeoutMs:positive(ctx.options?.waitTimeoutMs, 3_600_000, 86_400_000), notify, verifyNoGoal });
    status = () => ({...pilot.snapshot(), initialized:bd.initialized(), goalTools:goalMode});
    await pilot.init();
    async function initializeForSession(sessionID, signal) {
      const info = await ctx.session.get({ sessionID });
      if (info.parentID || !samePath(info.location?.directory, directory))
        throw new Error("Beads initialization requires a root session in this project directory.");
      return bd.initialize(signal);
    }
    await ctx.command.transform(editor => {
      const command = (name, description, action) => editor.add({ name, description, execute:async ({sessionID,prompt}) => {
        try { await action(sessionID, prompt.text.trim()); }
        catch (error) { await pilot.report(sessionID, String(error.message ?? error)); }
      } });
      command("beads-init", "Initialize Beads in this repository without restarting OpenCode", async (sessionID, input) => {
        if (input) throw new Error("Usage: /beads-init");
        const result = await initializeForSession(sessionID);
        await pilot.report(sessionID, JSON.stringify(result));
      });
      command("beads-start", "Start autopilot: EPIC [CURRENT_IN_PROGRESS_TASK]", async (sessionID, input) => {
        const [epic, current, ...rest] = input.split(/\s+/);
        if (rest.length || !epic) throw new Error("Usage: /beads-start EPIC [CURRENT]");
        if (!bd.initialized()) throw new Error("Beads is not initialized. Run /beads-init first.");
        await pilot.start(sessionID, epic, current || null);
        if (pilot.snapshot().phase === "running") await pilot.report(sessionID, JSON.stringify(status()));
      });
      command("beads-pause", "Pause automatic continuation", sessionID => pilot.commandPause(sessionID));
      command("beads-resume", "Resume a paused run", async sessionID => {await pilot.resume(sessionID); await pilot.report(sessionID, JSON.stringify(status()));});
      command("beads-stop", "Stop automatic continuation", sessionID => pilot.commandPause(sessionID, true));
      command("beads-status", "Show autopilot state", sessionID => pilot.report(sessionID,
        JSON.stringify(status())));
    });
    await ctx.tool.transform(editor => {
      const tools = [
        definition("beads_init", "Explicitly initialize Beads in the current Git repository when the user requests task tracking. Does not overwrite an existing workspace or install Git hooks.", {}, [],
          (_, c) => initializeForSession(c.sessionID, c.signal)),
        definition("beads_start", "Start automatic continuation (autopilot) for an epic in this session. Use only when the user explicitly asks to enable autopilot for that epic.", {epic_id:string,current:string}, ["epic_id"],
          async ({epic_id,current}, c) => {
            if (!bd.initialized()) throw new Error("Beads is not initialized. Run /beads-init or call beads_init first.");
            const epic = idOf(epic_id), active = current === undefined ? null : idOf(current);
            await ctx.permission?.assert({
              sessionID: c.sessionID, agent: c.agent,
              source: {type:"tool", messageID:c.messageID, id:c.id},
              action: "beads_start", resources: [epic], save: [epic],
            });
            await pilot.start(c.sessionID, epic, active);
            return status();
          }),
        definition("beads_status", "Read the actual autopilot phase, current task, wait stage and pause reason. Does not change any tasks.", {}, [], () => status()),
        definition("beads_get", "Get one Beads issue and its acceptance criteria by ID.", {id:string}, ["id"],
          ({id}, c) => bd.get(idOf(id), c.signal)),
        definition("beads_ready", "List ready unassigned tasks in an epic (compact summary).", {epic_id:string}, ["epic_id"],
          async ({epic_id}, c) => (await inspectEpic(bd, idOf(epic_id), c.signal)).ready.slice(0,20).map(brief)),
        definition("beads_progress", "Get compact status counts for an epic.", {epic_id:string}, ["epic_id"],
          async ({epic_id}, c) => {const v = await inspectEpic(bd,idOf(epic_id),c.signal); return {epic:brief(v.epic),total:v.items.size,pending:v.pending.length,ready:v.ready.length};}),
        definition("beads_claim", "Atomically claim a task by ID.", {id:string}, ["id"],
          ({id},c) => pilot.claim(id,c.sessionID,c.signal)),
        definition("beads_close", "Close a verified task by ID, recording the result.", {id:string,reason:string}, ["id","reason"],
          async ({id,reason},c) => {await bd.close(pilot.assertMutable(id,c.sessionID),reason,c.signal);return {id,status:"closed"};}),
        definition("beads_block", "Block a task by ID and append the blocker to notes.", {id:string,reason:string}, ["id","reason"],
          async ({id,reason},c) => {await bd.block(pilot.assertMutable(id,c.sessionID),reason,c.signal);return {id,status:"blocked"};}),
        definition("beads_note", "Append a note without rewriting issue fields.", {id:string,note:string}, ["id","note"],
          async ({id,note},c) => {await bd.note(pilot.assertMutable(id,c.sessionID),note,c.signal);return {id,noted:true};}),
        definition("beads_create_epic", "Create a new epic during explicit planning, before autopilot starts.", {title:string,description:string}, ["title","description"],
          ({title,description},c) => {pilot.assertPlanning(c.sessionID,null);return bd.create(title,description,"epic",null,c.signal);}),
        definition("beads_add", "Create one child task under an epic. Include acceptance criteria in description.", {epic_id:string,title:string,description:string}, ["epic_id","title","description"],
          async ({epic_id,title,description},c) => {
            pilot.assertPlanning(c.sessionID,idOf(epic_id));
            if (typeOf(await bd.get(epic_id,c.signal)) !== "epic") throw new Error("Parent must be an epic");
            return bd.create(title,description,"task",epic_id,c.signal);
          }),
        definition("beads_depend", "In planning only, make one task depend on a blocking task.", {id:string,blocker_id:string}, ["id","blocker_id"],
          async ({id,blocker_id},c) => {pilot.assertPlanning(c.sessionID,null);await bd.depend(id,blocker_id,c.signal);return {id,blocker_id};}),
        definition("beads_prime", "Read Beads workflow and command reference when needed.", {}, [],
          (_,c) => bd.raw(["prime"],c.signal)),
      ];
      for (const tool of tools) editor.add(tool);
    });
    // Filter the actual request's tool snapshot, not the global registry.
    await ctx.session.hook("context", event => filterGoalTools(event, pilot.snapshot(), goalMode, goalIDs, bd.initialized()));
    // Normal user messages pause the run. Synthetic continuation messages bypass this hook.
    await ctx.session.hook("prompt", event =>
      pilot.manualPrompt(event.sessionID).catch(error => console.error("[Beads] " + error.message)));
    if (process.env.BEADS_DISABLE_COMPACT !== "1") {
      await ctx.session.hook("compaction", event => {
        const run = pilot.snapshot();
        if (run.sessionID === event.sessionID && run.phase !== "stopped")
          event.system.push({type:"text",text:"Retain Beads run cursor in the summary: epic " +
            run.epicID + ", current task " + (run.current ?? "none") +
            ". Read the task with beads_get; do not reconstruct the issue tracker."});
      });
    }
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({signal:controller.signal,types:["session.inbox.delivered","session.execution.started","session.execution.succeeded","session.execution.failed","session.execution.interrupted","session.archived","session.deleted","session.moved"]})) {
          pilot.onEvent(event);
        }
        if (!controller.signal.aborted) throw new Error("Subscription closed");
      } catch (error) {
        if (!controller.signal.aborted) {
          await pilot.eventFailure(error).catch(console.error);
          console.error("[Beads] event subscription failed", error);
        }
      }
    })();
    return () => { controller.abort(); pilot.dispose(); };
  },
};
