# Beads AutoPilot for OpenCode 2.x

The original `beads.js` remains unchanged for legacy OpenCode. The new
`beads-autopilot.js` uses OpenCode's V2 server plugin API. It is a standalone
server entry with no additional runtime npm dependencies and does not require MCP.
The V2 package also exports a TUI notice listener and a read-only RPC.

## Install

Requirements: OpenCode 2.x with the V2 plugin API and Beads CLI (`bd`)
on PATH. Beads must support `list --parent --status all --limit 0 --json`,
`ready --parent --unassigned --limit 0 --json`, and `update --claim`.

### Recommended: install directly from GitHub

```bash
opencode plugin add "github:magiicking/opencode_beads_plugin#main"
opencode plugin list
```

Alternatively add the following entry to the `plugins` array of your global
or project OpenCode V2 configuration (preserve other existing entries):

```json
{
  "plugins": ["github:magiicking/opencode_beads_plugin#main"]
}
```

The branch reference follows `main`, rather than a fixed commit. The native
OpenCode package manager checks for updates at startup and periodically
(every 24 hours); to request an update explicitly:

```bash
opencode plugin update "github:magiicking/opencode_beads_plugin#main"
```

See [OpenCode plugin installation](https://opencode.ai/docs/plugins/) for
package management. Restart OpenCode's service if necessary to load a newly
installed package. Remove or move any previously copied
`beads-autopilot.js` files out of global/project plugin directories before
using package installation, to avoid loading two copies.

The package exports the V2 server plugin and its TUI companion; the legacy V1 file is excluded. No runtime npm dependencies
or npm registry publication are needed. Direct file discovery in
`.opencode/plugins/` remains supported, but manually copied files do not
automatically track GitHub. Do not copy the legacy V1 `beads.js` alongside it.

### Initialize a project on demand

Commands and tools are registered even when Beads is not initialized. Merely
opening OpenCode does not invoke `bd` or create a Beads database.

In the root session of a Git repository, run `/beads-init`, or ask the agent
to use `beads_init`. The plugin runs
`bd init --quiet --skip-hooks --skip-agents` only if `.beads/` does not
exist, then verifies it using `bd status --json`. It does not install Git
hooks or agent instruction files. Beads itself may create its normal project
metadata. Existing workspaces are verified, not reinitialized; if verification
fails, diagnose the existing workspace instead of deleting it.

The other tools and autopilot can be used immediately without restarting
OpenCode. If you initialize the project yourself with `bd init`, the plugin
also recognizes it without a restart.

## Workflow

0. If needed, run `/beads-init` (or ask the agent to call `beads_init`).
1. Ask the agent to create a Beads epic and child tasks with acceptance
   criteria and dependencies. Or create them yourself:
   ```bash
   bd create "Implement module" --type epic --description "Goal and acceptance criteria"
   bd create "Implement parser" --parent EPIC_ID --type task --description "Implement and test the parser"
   bd create "Integration tests" --parent EPIC_ID --type task --description "Verify parser integration"
   bd dep add TEST_TASK_ID PARSER_TASK_ID --type blocks
   ```
   Substitute actual IDs returned by `bd create`.
2. Run `/beads-start EPIC_ID` in the OpenCode root session, or ask the agent
   to call `beads_start(epic_id)` (for example, "enable autopilot for this
   epic").
3. The plugin finds an unassigned ready task in the epic, claims it atomically,
   verifies it is assigned and in progress **before returning from the start
   command/tool**, then waits for the current execution to finish in the
   background. It rechecks Beads and sends the current or next task ID as a
   queued synthetic message to **the same session**. Calling beads_claim on
   the already claimed current task is idempotent.
4. The agent reads the task, works on it, verifies it, and calls `beads_close`
   or `beads_block`. On successful execution completion the plugin reads Beads
   and continues only after its own inbox item is delivered and that execution
   succeeds, without invoking a second model or rewriting a goal.
5. The plugin pauses if work is blocked or already assigned, or if a safety
   limit or error occurs. After all work items close, the user reviews and
   closes the epic manually.

Commands:

| Command | Effect |
|---|---|
| `/beads-init` | Initialize Beads in the current Git project, or verify its existing workspace. |
| `/beads-start EPIC [CURRENT]` | Start. Optional CURRENT explicitly selects an existing in-progress child task. |
| `/beads-status` | Read whether the workspace directory exists, the saved run cursor and reason for pause. |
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

- `beads_init()` (explicit, idempotent project initialization)
- `beads_start(epic_id, current?)` (start autopilot on explicit user request;
  checks permission action `beads_start` for the epic ID)
- `beads_create_epic(title, description)`
- `beads_add(epic_id, title, description)`
- `beads_depend(id, blocker_id)` (planning only)
- `beads_status()` (read-only, actual phase, stage, current task, pause reason and options)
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

The default OpenCode permission policy allows `beads_start`, so the agent can
start a run when explicitly asked. To require confirmation or block model
initiation, add a permission rule for action `beads_start`
(`{ "action": "beads_start", "resource": "*", "effect": "ask" }`). The
`/beads-start` command remains available to the user regardless of that rule.

## Design choices and limits

- All task state resides in Beads; the plugin stores only a session-bound run
  cursor and counters in OpenCode plugin storage.
- The model receives one short task-ID continuation, not a regenerated goal or
  task graph. It retains its existing session, model and agent. The context hook adds only a short current-task reminder and removes
  configured conflicting Goal tools from outgoing requests; the compaction
  hook adds a compact cursor to the compaction request. The legacy automatic `bd prime` injection is replaced
  with the on-demand `beads_prime` tool in V2.
- Selection checks both blocker-aware `bd ready` and the epic child tree,
  excludes unsafe/unsupported task types and tasks already assigned to another
  actor, then sorts by priority, creation time, and ID. Nested epics are
  traversed; tasks should be leaves (arbitrary task-as-parent nesting is not
  supported). Epic containers are not auto-claimed or closed.
- The default limits are 100 automatic turns per run, 3 automatic turns per
  task without closing it, 30 seconds per Beads command, and one hour waiting
  for the active OpenCode execution to become idle. These are bounded
  safeguards, not a detector of whether code actually changed. Explicit
  `/beads-resume` resets the counters. A blocked current task pauses the run;
  use Beads to resolve it or start again to work on another ready task.
- Errors, malformed CLI JSON, claim failures and assignment changes pause the
  run. External Beads modifications can still race with any process, so use
  one autopilot per project/worktree; distributed locking across independent
  OpenCode server processes is not implemented.
- `bd` is launched directly with an argv array, explicit working directory,
  timeout, and `windowsHide: true`, never through an interpolated shell.
- Linux and Windows are intended targets. The end-to-end smoke test passed on
  Windows with OpenCode 2.4.0 and 2.5.0 and Beads 1.4.1 before v0.3.0.
  The v0.3.0 changes have unit/subprocess coverage and were checked against
  the v2.5.0 source; repeat the live smoke test for this release.
- Not implemented: watchdog for a model stuck during a single generation or
  tool call, forced test-command gates before closing, parallel workers, or
  automatic pushes/sync. Close reason is supplied by the model, not verified by
  the plugin.

Advanced V2 package plugin options, if loading via a configured plugin package
instead of direct file discovery: `bdPath` (absolute executable path),
`timeoutMs`, `maxTurns`, `maxAttempts`, `waitTimeoutMs` (1–86,400,000 ms; default
3,600,000), `goalTools` and `extraGoalTools`. For a directly discovered file defaults
apply; set options in the code only if needed. `BEADS_DISABLE_COMPACT=1` disables
the compaction cursor hook.

## Status and diagnostics (v0.3.0)

`/beads-status` shows a TUI notification, without asking the model for a
response. The package exports `./tui` and OpenCode normally loads it beside
the server component. If using a remote server or missing notifications,
add the same package to the TUI's `cli.json` plugins array:

```json
{"plugins":["github:magiicking/opencode_beads_plugin#main"]}
```

All commands also log their results on the OpenCode server. If RPC cannot be
registered (e.g. old host or manually copied single file), output falls back
to a non-resuming synthetic message and server log. Such messages are not
guaranteed to be rendered immediately by OpenCode. Desktop has no dedicated
GUI companion in this release. `beads_status` works independently of the TUI.
The read-only `beads-autopilot/status` RPC is available to API clients.

Stages: `selecting`, `waiting_for_idle`, `dispatching`,
`awaiting_delivery`, `awaiting_execution`, and the terminal/pause phase.
The initial selection uses phase `starting`; phase `running` is published
only after successful claim verification. An empty or blocked epic pauses
rather than returning a misleading running state. The server logs transitions,
claims, execution IDs (event IDs, not model text), and pause reasons under
`[Beads]`. Start the service with `--print-logs` when troubleshooting.

For slow local models, configure independently from the bd subprocess timeout:

```json
{
  "plugins":[
    {
      "package":"github:magiicking/opencode_beads_plugin#main",
      "options":{"waitTimeoutMs":7200000,"timeoutMs":30000,"goalTools":"active"}
    }
  ]
}
```

This waits up to two hours for the previous OpenCode execution to become idle;
a timeout pauses the run, retaining the claimed task. It does NOT interrupt
a model generation or impose a per-tool watchdog. Use status to distinguish
waiting for idle from waiting for the delivered task execution.

## Avoid mixing Goal and Beads

OpenCode 2.2.1+ has an independent native `/goal` loop; in v2.5.0 the built-in
plugin is `opencode.goal` (source: `packages/core/src/plugin/goal.ts`), not
`update_goal_plan`. The latter belongs to the third-party
`@prevalentware/opencode-goal-plugin`. Remove that package from both
server/project `opencode.json(c)` and, if installed there, TUI `cli.json`.
If a native Goal is active in the session, run `/goal pause` or `/goal clear`
before starting Beads. When available, the native Goal read-only RPC is checked
before start/resume and before/after idle wait; an active native goal is rejected
or pauses Beads. On older/incompatible hosts the check logs a warning;
no Goal state is changed automatically.

By default `goalTools: "active"` hides the exact known third-party Goal tool
IDs only in the owning active Beads session. `"project"` hides them in
initialized project requests, including outside autopilot; `"off"` disables
the filter and native-Goal check. Set `extraGoalTools` to an array of other
exact tool IDs if needed. This is a per-request context hook, not a global
permission change, and does not unload the other plugin or cancel its own
continuation loop. An in-flight model request cannot be retroactively changed.

## Tests

```bash
npm test
npm pack --dry-run
npm run test:opencode
```

The smoke test needs `git`, `opencode`, and `bd`. It launches a private
OpenCode server in a temporary Git repository, uses real Beads and a local
scripted model, and verifies that the autopilot closes two tasks in one session
without closing their epic. It does not use a paid provider or alter your
OpenCode settings. On Windows, if `opencode` is installed as an npm shim,
set `OPENCODE_SMOKE_BIN` to the underlying `.exe`. Set `BEADS_SMOKE_BIN` to the
absolute path to `bd.exe` if Node cannot launch it by name; OpenCode still
tests the plugin's default `bd` lookup.

API references: [OpenCode V2 server plugins](https://opencode.ai/docs/build/plugins/server/),
[V1 migration](https://opencode.ai/docs/build/plugins/migrate-v1/),
[Beads](https://github.com/steveyegge/beads).
