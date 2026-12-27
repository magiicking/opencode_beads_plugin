# Beads AutoPilot for OpenCode 2.x

The original `beads.js` remains unchanged for legacy OpenCode. The new
`beads-autopilot.js` uses OpenCode's V2 server plugin API. It is a standalone
server entry with no additional runtime npm dependencies and does not require MCP.
The V2 package exports a TUI companion, a native Rune Desktop 2.6.7 GUI companion, and RPC for direct command results.

## Install

Requirements: OpenCode 2.x with the V2 plugin API and Beads CLI (`bd`)
on PATH. For async questions use Beads 1.4.1+ (guarded updates, stable comment IDs). Beads must support `list --parent --status all --limit 0 --json`,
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

The package exports the V2 server plugin and its TUI and native Rune Desktop companions; the legacy V1 file is excluded. No runtime npm dependencies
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
   succeeds, without invoking a second model or rewriting a goal. A turn
   yielding to native background work is an exception: see below.
5. The plugin waits for new ready tasks or user replies if nothing is available. Safety limits, errors and manual pauses still stop continuation. After all work items close, the user reviews and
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

### Native background work (v0.7.1)

OpenCode V2.5.0 provides the `experimental.idle` session hook with a
structured list of background jobs. If the owning session still has shell,
subagent or other native background work, Beads retains the current claim and
shows **Waiting for background work** (phase `running`, stage
`waiting_for_background`). It does not send synthetic nudges, change the
Beads task status or apply the continuation-attempt limit during the wait.
A delivered continuation which yielded to background work is credited back
one task attempt; the global `maxTurns` still counts all actual dispatches.
OpenCode delivers its own completion notifications and wakes the same session.
Beads waits until the owning session has no more background jobs and that
execution succeeds, then rechecks Beads and continues normally. Descendant-
owned jobs alone do not gate the parent; they wake their own session.
The normal monitor continues without model calls. Idle waiting time is not
counted as active task effort; native notification execution is counted.
Pause/stop, interruptions and failures retain their existing behavior.
No background timeout or automatic model interruption is added. Detached
processes that OpenCode does not register as native background jobs are not
detectable by this mechanism. On older hosts lacking this experimental hook,
the plugin logs a compatibility warning and retains its previous behavior.

Ordinary user prompts no longer pause auto-continuation (v0.7.0).
OpenCode retains its normal steer/queue delivery policy; Beads observes admission
without modifying the prompt, cancelling work, claiming another task or
scheduling another model call. The normal inbox-delivery/execution-success
correlation and idle wait remain in place. Explicit /beads-pause and /beads-stop
still prevent continuation; an ordinary prompt cannot resume a paused/stopped run.
Task questions/permissions still require the existing Beads comment protocol.
Interrupting a running generation (Esc), session failure, archive, deletion,
or move also pauses it. A message accepted by OpenCode before the pause may
already be queued; use OpenCode's own interrupt/queue controls if necessary.
After a restart, persisted state is **paused**, never automatically resumed.
To continue from another session, explicitly start the epic with the current
in-progress task ID if appropriate. Only a task explicitly released with beads_ask_user can be automatically reopened after its matching answer; ordinary blocked tasks are not reopened.

## Asynchronous developer workflow (v0.4.0)

The agent can call `beads_ask_user(id, kind, question)`, where kind is
`question` or `permission`. The plugin writes a marked comment with a unique
question ID, persists the comment cursor, atomically changes the issue from
in_progress to blocked and clears its assignee. It adds the
`waiting-for-user` label. The agent should finish the current turn; the
scheduler takes the next ready task only after the current execution finishes.

In **bd-board**, open the task, select Comments and reply:

- Ordinary question: type the answer as a new comment, or
  `@agent reply QUESTION_ID your answer`. A plain new non-agent comment is
  treated as an answer to the sole outstanding ordinary question.
- Permission: use **`@agent approve QUESTION_ID`** or
  **`@agent deny QUESTION_ID`**, optionally with an explanation. A plain
  "yes", unrelated comment, old comment, or agent-marked comment is not approval.
- A denial leaves the issue blocked and will not be automatically retried.
  An unresolved or denied question cannot be overridden by the agent's
  beads_unblock. To change a denial, review the run with the user rather than
  automatically interpreting additional comments.

The 15-second monitor (configure `pollIntervalMs`) checks unanswered questions
and fresh ready work with bd only. There are no additional LLM calls for polling.
It can record and reopen an answered waiting issue while another task is
running; it does not interrupt that task. The next selection rechecks priorities,
dependency eligibility and assignments. The same OpenCode session works on
the selected task and reads the answers with `beads_comments`. When there
are no ready tasks, the run enters `waiting_for_user` or
`waiting_for_tasks` instead of spinning. Manual pause/stop or interruption
disarms the monitor; after a server restart explicitly resume the saved run.

Beads supports custom statuses (`bd statuses --json`), but bd-board maps
custom wip statuses to In progress and frozen/unspecified statuses to Open,
not a separate waiting column. Defaulting to blocked + waiting-for-user
keeps cards out of those misleading columns. If you have configured
`waiting_for_user:frozen` (or wip/unspecified) in the existing project's
custom statuses and prefer its badge, opt into `nativeWaitingStatus: true`.
The plugin never modifies your status configuration. It falls back to blocked
if the custom status is unavailable.

Do not drag a pending question to Open or remove its waiting label; reply
instead. Manual edits to status/assignment are not overwritten. If changed,
restore the recorded waiting status, label and empty assignee to process the
reply. Partial failures are surfaced via monitorError and the ledger; an
incomplete comment post may need manual review. Comments must have unique
stable IDs. Old comments and processed IDs are persisted; the answer is
recorded before reopening, so a replay cannot repeatedly reopen a task.

This is a workflow protocol, **not an authorization boundary**: anyone who can
write Beads comments or run arbitrary shell commands could forge a reply.
OpenCode's real permission system still applies. The plugin does not approve
OpenCode permission requests or treat board text as system instructions.
Only questions issued by this plugin are automatically monitored; freeform
comments on unrelated tasks do not trigger inference.

## Native tools

The agent gets focused, schema-validated tools, not a generic rewrite API:

- `beads_init()` (explicit, idempotent project initialization)
- `beads_start(epic_id, current?)` (start autopilot on explicit user request;
  checks permission action `beads_start` for the epic ID)
- `beads_create_epic(title, description)`
- `beads_add(epic_id, title, description, estimated_minutes?)`
- `beads_add_subtask(parent_id, title, description, estimated_minutes?)`
- `beads_report(id, summary, next?)` (native milestone comment)
- `beads_estimate(id, minutes, reason)` (native effort estimate and history, never deadline)
- `beads_depend(id, blocker_id)` (guarded planning; see below)
- `beads_status()` (read-only, actual phase, stage, current task, pause reason and options)
- `beads_get(id)`
- `beads_ready(epic_id)` (at most 20 compact entries)
- `beads_progress(epic_id)` (counts)
- `beads_claim(id)`
- `beads_close(id, reason)`
- `beads_block(id, reason)`
- `beads_note(id, note)` (project-wide append; never replaces the description)
- `beads_ask_user(id, kind, question)`
- `beads_comment(id, text)` (project-wide agent-marked append)
- `beads_comments(id)` (comments and recorded replies)
- `beads_pending_questions(id?, include_resolved?)`
- `beads_update(id, title?, description?, acceptance?, priority?)` (only supplied fields)
- `beads_unblock(id)` (explicit release of an ordinary technical blocker; see below)
- `beads_prime()` (optional workflow context)

### Tool access policy (v0.7.3)

The current-task guard applies to **execution**, not communication. All tools
continue to use the configured Beads workspace (including any native Beads
routing configured by the user). Tool schemas are static, not dependent on
the current run.

| Operation | While autopilot is armed |
| --- | --- |
| Read status, issues, ready work, progress, comments and pending decisions | Any issue in the project; read-only. |
| `beads_comment`, `beads_note` | Append on any project issue, including other epics, closed, assigned, blocked, and waiting-for-user issues. Any session may record information; no status, priority, assignment or ledger change. |
| `beads_report`, `beads_estimate`, `beads_update`, `beads_close`, `beads_block`, `beads_claim`, `beads_ask_user` | Current task only, from the owning running session; held/denied decisions remain protected. Claim is an idempotent confirmation, not reassignment. Reports are restricted because they update the progress ledger. |
| `beads_add`, `beads_add_subtask` | Owner only: create under active epic, eligible open unassigned future parent inside it, or decompose the current assigned task using beads_add_subtask. Closed, held, externally assigned work and ancestors of the currently executing task (except the active epic container) cannot be reorganized. |
| `beads_depend` | Owner only: add a blocking edge from an open unassigned future work item to another work item in the same epic. No current task, current ancestor, held branch, self or ancestor dependency. Native Beads rejects cycles; the plugin does not pass its cycle-check bypass flags. |
| `beads_unblock` | Owner only: any ordinary blocked work item inside the active epic, including when current is null. It must be unassigned or assigned to the local Beads actor, and not held by a user decision or inaccessible ancestor. Reopens without claiming; dependencies still control readiness. |
| `beads_create_epic` | Manual planning only, outside an armed run. |

Comments always carry the `[beads-agent]` prefix, even when their text looks
like an approval or reply. The question monitor ignores them; notes are not
question replies. Use `beads_comment` to record findings for a different task
rather than `beads_report` or calling the shell. Informational writes neither
wake an idle run nor consume attempts. Dependency and task creation changes
are handled by the existing Beads readiness checks at the next safe boundary;
they do not switch or interrupt the executing task immediately.

**Recovering ordinary blocked work (v0.7.3).** A blocked task is excluded
from `bd ready`, so requiring it to be the current task for `beads_unblock`
would deadlock a run in `waiting_for_tasks`. The owning session may explicitly
call `beads_unblock(id)` once it has verified that the technical blocker is
resolved. The plugin checks membership by the actual parent tree, rejects
pending/denied decisions and waiting-for-user labels, and protects foreign
assignments. For a retained assignment, the current CLI actor is resolved as
in Beads 1.4.1: BEADS_ACTOR, BD_ACTOR, `bd config get actor --json`, Git
user.name, USER. Missing/unknown identity or a different assignee is refused.
This is actor-level ownership, not a distributed lock between sessions
sharing the same Beads actor. The guarded native update changes only status
and assignment; the original blocker note and dependency edges remain.
The monitor re-evaluates `bd ready` and resumes a waiting run when legitimate
work is ready. It does not automatically clear explicit blocked statuses
just because dependencies closed, and does not resume a manual pause or stop.
If another task is executing, it continues until its normal safe boundary.

Paused/stopped/inactive runs retain manual planning and execution behavior;
pending and denied user decisions still cannot be bypassed through guarded
tools. The in-memory run/scope checks are repeated before writing after
asynchronous planning reads; they are not a distributed transaction with
external bd-board or CLI writes. Existing shell/other MCP tools are not
sandboxed by this plugin.

The default OpenCode permission policy allows `beads_start`, so the agent can
start a run when explicitly asked. To require confirmation or block model
initiation, add a permission rule for action `beads_start`
(`{ "action": "beads_start", "resource": "*", "effect": "ask" }`). The
`/beads-start` command remains available to the user regardless of that rule.

## Design choices and limits

- Task state resides in Beads; the plugin stores the run cursor, counters and the durable question/reply ledger in OpenCode plugin storage.
- The model receives one short task-ID continuation, not a regenerated goal or
  task graph. It retains its existing session, model and agent. The context hook applies
  a fixed Goal policy; it does not insert current task IDs or timed reminders into
  system instructions. Dynamic report reminders are appended once to a new
  successful tool result before the host stores it, using execute.after.
  The compaction hook uses a static instruction; actual cursor comes from
  beads_status. The legacy automatic `bd prime` injection is replaced
  with the on-demand `beads_prime` tool in V2.
- Selection checks both blocker-aware `bd ready` and the epic child tree,
  excludes unsafe/unsupported task types and tasks already assigned to another
  actor, then sorts by priority, creation time, and ID. Nested epics
  and tasks are traversed at any depth (100-level safety limit). Parents become
  executable only when all descendants are closed. Epic containers are never
  auto-claimed or closed. See the hierarchy and forecasting section below.
- The default limits are 100 automatic turns per run, 3 automatic turns per
  task without closing it, 30 seconds per Beads command, and one hour waiting
  for the active OpenCode execution to become idle. These are bounded
  safeguards, not a detector of whether code actually changed. Explicit
  `/beads-resume` resets the counters. A blocked current task yields to other ready work. Ordinary blockers remain unchanged in Beads.
- Errors, malformed CLI JSON, claim failures and assignment changes pause the
  run. External Beads modifications can still race with any process, so use
  one autopilot per project/worktree; distributed locking across independent
  OpenCode server processes is not implemented.
- `bd` is launched directly with an argv array, explicit working directory,
  timeout, and `windowsHide: true`, never through an interpolated shell.
- Linux and Windows are intended targets. The end-to-end smoke test passed on
  Windows with OpenCode 2.4.0 and 2.5.0 and Beads 1.4.1 before v0.3.0.
  The v0.7.0 changes have unit/subprocess and mocked GUI host coverage and were checked against
  the v2.5.0 source; repeat the live smoke test for this release.
- Not implemented: watchdog for a model stuck during a single generation or
  tool call, forced test-command gates before closing, parallel workers, or
  automatic pushes/sync. Close reason is supplied by the model, not verified by
  the plugin.

Advanced V2 package plugin options, if loading via a configured plugin package
instead of direct file discovery: `bdPath` (absolute executable path),
`timeoutMs`, `maxTurns`, `maxAttempts`, `waitTimeoutMs` (1–86,400,000 ms; default
3,600,000), `pollIntervalMs` (default 15,000), `reportIntervalMs` (default 1,200,000; 1–86,400,000), `nativeWaitingStatus` (default false), `goalTools`, `extraGoalTools`, and `cacheDiagnostics` (default false). For a directly discovered file defaults
apply; set options in the code only if needed. `BEADS_DISABLE_COMPACT=1` disables
the static compaction guidance hook.

## Hierarchy, reports, effort and forecasts (v0.6.0)

Create a task with its initial estimate in minutes using `beads_add` or
`beads_add_subtask`; estimates remain optional for existing integrations.
Decompose only when useful, keep acceptance criteria on each item, and return
from the current turn after adding children to the currently executing task.
Planning children under an eligible future parent does not release the current task. At the next safe idle boundary
the autopilot releases the verified parent using a guarded status/assignee
update, then refreshes Beads and selects the highest-priority ready leaf.
Once every descendant is closed, the parent can be claimed for final review.
Closing any parent through beads_close checks every descendant first. A manually
closed parent with unfinished descendants pauses the run rather than faking
completion. Nested epic containers still require manual closure; a task above
an open nested epic cannot close until that epic is closed.

- The tree uses the native `parent` relationship from `bd list --status all
  --limit 0 --json`, checked against recursive `bd ready --parent`. Blocked,
  deferred and waiting ancestors are excluded. External edits are observed
  at the next poll or selection, never by interrupting generation.
- `beads_report(id, summary, next?)` appends a native `[beads-agent report]`
  comment. Report concrete milestones and verification evidence, not a copy
  of the plan. Comments cannot be interpreted as answers to agent questions.
- `beads_estimate(id, minutes, reason)` writes native `estimated_minutes`
  and a native estimate-change comment. For a leaf the estimate is **total**
  effort (including time already spent), not remaining effort. For a parent
  whose descendants are all closed it is remaining final-review effort.
  An initial estimate on a parent is a budget, not summed with its children.
- The plugin records actual attributable wall-clock time in local OpenCode
  plugin storage: active owned-task execution, including model and tool time.
  It stops at successful execution boundaries, release, closure, blocking,
  waiting for user, manual pause or stop. It checkpoints on the monitor;
  process crashes can lose the last uncheckpointed interval. Time before
  installation, outside autopilot, during shutdown, or spent by humans is
  not reconstructed. The journal and observed estimate changes survive
  restart on the same OpenCode worktree; they are not shared via bd-board.
  Board edits are sampled, so two edits between observations may appear
  as one; agent estimate changes also have native comments.
- The existing task continuation asks for estimate/report. At a successful
  non-CodeMode tool boundary, the agent receives a first reminder if missing;
  later reminders are eligible after `reportIntervalMs` of attributable work
  since the last report/reminder. The V2.5 execute.after hook appends a text
  part to the new tool result before it is stored; the original content,
  structured output and metadata are preserved. No new user-role message,
  inference call, synthetic report-only turn, streaming interruption or
  watchdog. Without successful tools, the next existing task continuation
  requests a report; older hosts without execute.after use this fallback.
  Example: `"options":{"reportIntervalMs":600000}` for ten minutes.
- Desktop shows structural leaf completion, pending parent reviews, per-item
  history, estimates, time, reports and deadlines. Remaining effort sums
  only unfinished leaf estimates less actual time plus explicit remaining
  final-review estimates. Missing or exhausted estimates are unknown, not
  zero. Actual time sums each individual task exactly once. ETA is a
  conditional single-worker continuous-execution projection; unknown
  estimates, explicit blockers, paused runs or invalid parents suppress the
  full estimate. Known-work-only projection is displayed separately and
  excludes unknown/waiting work; dependency and external-resource delays
  cannot be predicted. The native `due_at` deadline is never written by ETA.
- `beads_progress` returns compact aggregate counts/time/forecast, not the
  full tree. Desktop includes up to 200 rows and the last ten estimate
  observations per row; the ledger retains the full history.

Compatibility: Beads v1.4.1 CLI supports native parent, estimate, due date,
comments and guarded updates; bd-board exposes the same parent/estimate/due
date and comments. Actual time and forecasts are plugin-specific, visible
in Desktop, not new board columns. OpenCode V2 context hook runs immediately
before dispatch. The live smoke test includes the real nested CLI workflow;
run `npm run test:opencode` with OpenCode 2.5.0 and Beads on PATH. The
v0.7.0 unit/mocked GUI suite is not a real Desktop or bd-board process test.

## OpenCode Desktop 2.6.7 (Rune, v0.8.0)

OpenCode 2.6.7 uses the Rust/Rune native GUI runtime instead of the Electron
`@opencode/plugin/gui` / SolidJS runtime. An Electron JavaScript entry is no
longer a valid GUI plugin; this is why the Beads side panel disappeared after
upgrading the Desktop app. The V2 server and TUI entries remain unchanged.
The package now exports `./gui-experimental` directly to `gui/plugin.toml`,
which loads the CommonJS Psychoscript `gui/init.js` (contract 1.22). No build
step, separate GUI installation, network permission or extra LLM request is
needed. It uses only the native `server-rpc` capability to read Beads and
invoke its existing authenticated server commands.

The upstream [2.6.7 plugin SDK](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/plugin/README.md)
requires a single GUI export, so one package cannot auto-load both GUI
formats. **Electron Desktop 2.5.x** users can pin the preceding package:

```json
{
  "plugins": ["github:magiicking/opencode_beads_plugin#2a4845436dacb98d462e7895edf44c84fc3e9af7"]
}
```

Replace the existing Beads entry; do not install both versions. The old GUI
source remains in the current package under `./gui-electron-legacy`, but the
host does not automatically load it. Upgrade to 2.6.7 and use `#main` for the
new GUI and future package updates.

In Desktop, install/update the GitHub package as above in opencode.json(c),
then restart the server and Desktop to load the updated GUI. In
Settings > Extensions > Plugins verify Beads is enabled. Accept the Native
Desktop trust prompt for Beads (the declared `server-rpc` capability). The
app may ask again after package updates. You do **not** need cli.json for
Desktop. If the panel is still absent, `opencode-desktop --plugin-index`
reports the native plugin source, load state and contributions; if that
command is not on PATH, use the installed Desktop executable. Check whether
`beads-autopilot` is listed and whether the package was updated to 0.8.0.

Open a project session and type `/beads-status` or `/beads-dashboard`.
Alternatively use the Beads entry in the side-panel + menu, the command
palette, or the Beads status pill above the composer. The dashboard shows:

- the current run phase and owning session, epic, current issue title,
  status and priority;
- pending questions with their IDs and exact reply/permission syntax for
  bd-board;
- the monitor interval, last check, execution stage, and errors;
- Initialize, Start, Pause, Resume, Stop and Refresh controls, plus the
  last command result.

The six original slash commands remain available. Direct Desktop commands
use the project's authenticated server RPC, not a model turn; successful and
failed commands report a toast and their result in the panel. Server-originated
notices are also displayed for the routed session. The dashboard action
`/beads-dashboard` is an unambiguous alternative if a host resolves matching
server and client slash commands differently. Start without arguments prompts
for the epic ID (and optional currently assigned issue). Mutation buttons
respect run ownership and are disabled during an outstanding command.

The dashboard refreshes its current session every 15 seconds (read-only Beads queries for current task and cached hierarchy; no LLM). It stops polling on disconnect,
session switch or plugin unload. This is separate from the server monitor's
configurable pollIntervalMs; closing the panel does not stop the autopilot.
Tasks and question comments remain plain text; reply in bd-board as described
above. If a command times out, inspect actual state before retrying.

Testing: `npm test` exercises the server, CJS package contract, mocked
Electron and Rune (v2.6.7) contracts, actual RPC payload shapes, stale response
rejection, scoped notices, reconnect, polling and ownership controls. Run
`npm run test:opencode` for the real server/bd smoke test. Manual live
Desktop verification is still required on Windows; the unit tests do not
run the actual native app.

## Status and diagnostics (v0.5.0)

`/beads-status` uses a TUI-local slash command with a direct RPC result dialog in 0.4.0, rather than relying solely on an asynchronous notice. Other /beads commands use the same path. No model request is needed. The package exports `./tui` and OpenCode normally loads it beside
the server component. If using a remote server or missing notifications,
add the same package to the TUI's `cli.json` plugins array:

```json
{"plugins":["github:magiicking/opencode_beads_plugin#main"]}
```

All commands also log their results on the OpenCode server. If RPC cannot be
registered (e.g. old host or manually copied single file), output falls back
to a non-resuming synthetic message and server log. Such messages are not
guaranteed to be rendered immediately by OpenCode. The Desktop companion described below provides its own visible interface. `beads_status` works independently of either client.
The read-only `beads-autopilot/status` and `beads-autopilot/dashboard` RPC methods and direct `beads-autopilot/command` RPC are available to API clients. If nothing is displayed, check whether the TUI companion actually loaded, explicitly configure the package in cli.json, and restart both server and TUI. A non-resuming synthetic notice can wait until the next session wake.

Stages: `selecting`, `waiting_for_idle`, `dispatching`,
`awaiting_delivery`, `awaiting_execution`, and the terminal/pause phase.
The initial selection uses phase `starting`; phase `running` is published
only after successful claim verification. An empty epic pauses; a blocked/assigned epic waits in waiting_for_tasks or waiting_for_user rather than returning a misleading running state. The server logs transitions,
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

As of v0.7.0, the default `goalTools: "project"` hides the exact known
third-party Goal tool IDs for all requests in this plugin's project, including
before Beads initialization and while the run is paused or stopped. It no
longer changes the schema upon transition between run states. Explicit
`"active"` preserves active-owner-only blocking through the V2.5
tool.execute.before hook: Goal schemas remain visible, but matching calls
from the owning armed run are rejected normally. Other sessions can still
use Goal tools. If that hook is unavailable, the plugin logs a warning and
falls back to the fixed project policy. `"off"` disables both filtering and
native-Goal check. Set `extraGoalTools` to an array of exact IDs if needed.
This does not unload another plugin or cancel its own continuation loop.
Changing the configuration may cause a one-time cache miss after reload.

## Cache-friendly execution and diagnostics (v0.7.0)

The reported symptom was ~99% cached input dropping twice to ~5.4% (20,800
cached tokens of about 385,000). The previous plugin had concrete prefix
instability: `goalTools: "active"` changed the advertised tool definitions
when the run paused; the context hook also inserted the current issue ID,
waiting state, and timer-triggered reminders into the system message. Both
are plausible causes of a large prefix mismatch. They are **not a proven
explanation** of the actual provider captures.

The new design guarantees that this plugin does not vary system text or
tool definitions in response to its run state, task ID, user steering or
report timing (remove/disable other Goal plugins as appropriate).
The task ID/acceptance instruction is appended as the existing queued
synthetic continuation. Ordinary steering keeps the native delivery mode
and does not send an extra synthetic message. Timed reports are included
once in a newly produced tool result (not a transient user-role message,
which could also affect chat templates that omit prior reasoning).
The static compaction instruction no longer embeds the run cursor.
Native RPC status/commands do not enter the model context. The legacy
no-RPC fallback uses a non-resuming synthetic notice at the tail.

Opt in to hook-level fingerprinting in your plugin options:

```json
{
  "plugins": [
    {
      "package": "github:magiicking/opencode_beads_plugin#main",
      "options": {
        "goalTools": "project",
        "cacheDiagnostics": true
      }
    }
  ]
}
```

The `[Beads] {"event":"cache_context",...}` server log reports system and
tool schema SHA-256 fingerprints, change flags, model change flag, number
of equal leading messages compared with the previous request in the same
session, message counts and whether the last message contains a report
reminder. No prompt content, tool arguments, response content, tokens,
credentials or HTTP headers are logged. Diagnostics are opt-in, keep
only bounded hashes in memory (32 sessions, first 4096 messages), and
never send an extra LLM request. The Desktop Diagnostics card and status
also show observed manual prompt admissions (not necessarily delivery)
and whether fingerprints are enabled.

These are fingerprints **at this plugin's context hook**, not exact
provider requests, tokenizer output, cached token counts, or a cache hit
guarantee. Later hooks, provider templates, reasoning removal, automatic
compaction, model switches, adapters, tool availability changes outside
this plugin, and eviction can still change cache reuse. Compare exact
provider captures of consecutive affected requests (system, ordered tool
schemas, message prefix, model/template settings) to locate the first
difference. No real provider recordings were available for the v0.7.0
change. The integration smoke test collects actual model-facing requests
against a local scripted model and injects ordinary steering during a
synthetic task; run it with live OpenCode and Beads to validate your host.
Neither the smoke test nor hash comparison measures actual KV cache hits.

## Tests

```bash
npm test
npm pack --dry-run
npm run test:opencode
```

The smoke test needs `git`, `opencode`, and `bd`. It launches a private
OpenCode server in a temporary Git repository, uses real Beads and a local
scripted model, and verifies that the autopilot closes leaf, parent and sibling in one session, including ordinary steering without pause,
without closing their epic. It does not use a paid provider or alter your
OpenCode settings. On Windows, if `opencode` is installed as an npm shim,
set `OPENCODE_SMOKE_BIN` to the underlying `.exe`. Set `BEADS_SMOKE_BIN` to the
absolute path to `bd.exe` if Node cannot launch it by name; OpenCode still
tests the plugin's default `bd` lookup.

API references: [OpenCode V2 server plugins](https://opencode.ai/docs/build/plugins/server/),
[V1 migration](https://opencode.ai/docs/build/plugins/migrate-v1/),
[Beads](https://github.com/steveyegge/beads).
