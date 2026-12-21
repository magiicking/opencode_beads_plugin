# Beads AutoPilot for OpenCode 2.x

The original `beads.js` remains unchanged for legacy OpenCode. The new
`beads-autopilot.js` uses OpenCode's V2 server plugin API. It is a standalone
file with no npm dependencies and does not require MCP.

## Install

Requirements: OpenCode 2.x with the V2 plugin API, Beads CLI (`bd`) on PATH,
and an initialized Beads project (`bd init`, a `.beads/` directory). The
plugin's command and tool registration is skipped in projects without Beads.
The Beads CLI must support `list --parent --status all --limit 0 --json`,
`ready --parent --unassigned --limit 0 --json`, and `update --claim`.

Clone this fork and place **only** `beads-autopilot.js` in your project's
`.opencode/plugins/` directory, or in your OpenCode global config's
`plugins/` directory. Do not copy the legacy V1 `beads.js` alongside it.
Restart OpenCode.

Linux (run in your project):

```bash
git clone https://github.com/magiicking/opencode_beads_plugin.git /tmp/opencode-beads-plugin
mkdir -p .opencode/plugins
cp /tmp/opencode-beads-plugin/beads-autopilot.js .opencode/plugins/
```

Windows PowerShell (run in your project):

```powershell
git clone https://github.com/magiicking/opencode_beads_plugin.git "$env:TEMP\opencode-beads-plugin"
New-Item -ItemType Directory -Force .opencode\plugins | Out-Null
Copy-Item "$env:TEMP\opencode-beads-plugin\beads-autopilot.js" .opencode\plugins\beads-autopilot.js
```

If cloning again, reuse/update the existing clone instead of cloning on top of it.

## Workflow

1. Ask the agent to create a Beads epic and child tasks with acceptance
   criteria and dependencies. Or create them yourself:
   ```bash
   bd create "Implement module" --type epic --description "Goal and acceptance criteria"
   bd create "Implement parser" --parent EPIC_ID --type task --description "Implement and test the parser"
   bd create "Integration tests" --parent EPIC_ID --type task --description "Verify parser integration"
   bd dep add TEST_TASK_ID PARSER_TASK_ID --type blocks
   ```
   Substitute actual IDs returned by `bd create`.
2. Run `/beads-start EPIC_ID` in the OpenCode root session.
3. The plugin finds an unassigned ready task in the epic, claims it atomically,
   then sends its ID as a short synthetic message to **the same session**.
4. The agent reads the task, works on it, verifies it, and calls `beads_close`
   or `beads_block`. On successful execution completion the plugin reads Beads
   and continues, without invoking a second model or rewriting a goal.
5. The plugin pauses if work is blocked or already assigned, or if a safety
   limit or error occurs. After all work items close, the user reviews and
   closes the epic manually.

Commands:

| Command | Effect |
|---|---|
| `/beads-start EPIC [CURRENT]` | Start. Optional CURRENT explicitly selects an existing in-progress child task. |
| `/beads-status` | Read the saved run cursor and reason for pause. |
| `/beads-pause` | Prevent future continuation. Does not abort a running reply. |
| `/beads-resume` | Resume a paused run in its original session; reset turn/attempt counters. |
| `/beads-stop` | Stop the run; does not release claims or abort an existing reply. |

Manual user prompts pause auto-continuation so normal steering remains possible.
Interrupting a running generation (Esc), session failure, archive, deletion,
or move also pauses it. A message accepted by OpenCode before the pause may
already be queued; use OpenCode's own interrupt/queue controls if necessary.
After a restart, persisted state is **paused**, never automatically resumed.
To continue from another session, explicitly start the epic with the current
in-progress task ID if appropriate. No Beads issue is automatically reopened,
unclaimed, or closed by the scheduler.

## Native tools

The agent gets focused, schema-validated tools, not a generic rewrite API:

- `beads_create_epic(title, description)`
- `beads_add(epic_id, title, description)`
- `beads_depend(id, blocker_id)` (planning only)
- `beads_get(id)`
- `beads_ready(epic_id)` (at most 20 compact entries)
- `beads_progress(epic_id)` (counts)
- `beads_claim(id)`
- `beads_close(id, reason)`
- `beads_block(id, reason)`
- `beads_note(id, note)` (appends, never replaces the description)
- `beads_prime()` (optional workflow context)

While a run is active, status-changing native tools can modify only its current
task in the owning session; newly created tasks must be direct children of the
active epic. Existing shell/other MCP tools are not sandboxed by this plugin.

## Design choices and limits

- All task state resides in Beads; the plugin stores only a session-bound run
  cursor and counters in OpenCode plugin storage.
- The model receives one short task-ID continuation, not a regenerated goal or
  task graph. It retains its existing session, model and agent. Normal system
  prompts are not modified; the compaction hook only adds a compact cursor to
  the compaction request. The legacy automatic `bd prime` injection is replaced
  with the on-demand `beads_prime` tool in V2.
- Selection checks both blocker-aware `bd ready` and the epic child tree,
  excludes unsafe/unsupported task types and tasks already assigned to another
  actor, then sorts by priority, creation time, and ID. Nested epics are
  traversed; tasks should be leaves (arbitrary task-as-parent nesting is not
  supported). Epic containers are not auto-claimed or closed.
- The default limits are 100 automatic turns per run, 3 automatic turns per
  task without closing it, and 30 seconds per Beads command. These are bounded
  safeguards, not a detector of whether code actually changed. Explicit
  `/beads-resume` resets the counters. A blocked current task pauses the run;
  use Beads to resolve it or start again to work on another ready task.
- Errors, malformed CLI JSON, claim failures and assignment changes pause the
  run. External Beads modifications can still race with any process, so use
  one autopilot per project/worktree; distributed locking across independent
  OpenCode server processes is not implemented.
- `bd` is launched directly with an argv array, explicit working directory,
  timeout, and `windowsHide: true`, never through an interpolated shell.
- Linux and Windows are intended targets. Test status: isolated Node tests
  with mocked Beads/OpenCode, plus a real child-process argv test. The exact
  OpenCode 2.5.0 / installed Beads combination still needs a live smoke test.
- Not implemented: watchdog for a model stuck during a single generation or
  tool call, forced test-command gates before closing, parallel workers, or
  automatic pushes/sync. Close reason is supplied by the model, not verified by
  the plugin.

Advanced V2 package plugin options, if loading via a configured plugin package
instead of direct file discovery: `bdPath` (absolute executable path),
`timeoutMs`, `maxTurns`, `maxAttempts`. For a directly discovered file defaults
apply; set options in the code only if needed. `BEADS_DISABLE_COMPACT=1` disables
the compaction cursor hook.

## Tests

```bash
node --test beads-autopilot.test.mjs
```

API references: [OpenCode V2 server plugins](https://opencode.ai/docs/build/plugins/server/),
[V1 migration](https://opencode.ai/docs/build/plugins/migrate-v1/),
[Beads](https://github.com/steveyegge/beads).
