# RindTest: `rind agents stop` without `--all` counts the Runtime's background tasks as work (2026-12-18)

> Status: implemented, not shipped. Code, tests and docs are changed; it takes effect at the next restart of production. Corresponds to item 12 of the to-optimize list and item 2 of section 5 of the shared issues list. Four more judgments of the same kind turned up while drafting; they are not changed and are left to the user, see section 9②.

## 1. Problem

The deal behind `rind agents stop` (without `--all`) is: stop when nothing is working; when something is, refuse and touch nothing. Two paths did not count the background tasks of the Runtime:

- **With the management service up**: the command sends `serviceShutdown` to the service (`agent-management/src/ipc.ts`). The service looked only at the running runs it has on record (`workload().working`); background tasks of the Runtime were not counted at all.
- **With no management service up**: the command line connects to the Runtime itself (`stopRuntimeAlone` in `frontend-cli/lib/agents-commands.js`) and reads `busy` from `runtime/info`. `busy` counts a turn that is running and a conversation waiting on an `on_exit` task; a task with `notify: "manual"` is not counted. Item 12 named the first place only; this one turned up while the work was done.

The consequence is the same on both: when the worker closes it terminates every task process it owns, and the task's record becomes `cancelled` with the reason `Worker shutting down`.

In plain words: in an ordinary conversation the model starts a dev server, puts it in the background and checks on it itself every now and then; no conversation is *waiting* for it. The user types `rind agents stop` in a terminal. Rind sees nobody working, stops the Runtime, the dev server goes with it, and the command prints `Stopped the background services.`

## 2. Evidence

A read-only scan of `/home/wesley/.rind/sessions/**/tasks.jsonl` (2026-12-18; 7,943 files, 331,804 tasks, 25,964 of them background tasks), streamed, keeping only status, notification kind and start and end times. Since 10-12, **13 background tasks** (10 `on_exit`, 3 `manual`) have `cancelled` / `Worker shutting down` as their last record, in 6 moments:

| Moment (UTC, local time in parentheses) | Host log's reason for stopping | Background tasks killed |
| --- | --- | --- |
| 10-12 11:07 (19:07) | the earliest stop in the log is from 10-23 | 6 `on_exit` |
| 10-14 05:49 (13:49) | same | 1 `on_exit` |
| 10-23 05:21 (13:21) | `shutdown` | 1 `on_exit` |
| 11-02 08:07 (16:07) | `shutdown` | 1 `manual` |
| 12-10 04:07 (12:07) | `SIGTERM` | 2 `manual`, 1 `on_exit` |
| 12-17 12:48 (20:48) | `shutdown` | 1 `on_exit` (the authorized restart of 12-17; the user chose the forced switch, see the [restart guide](guide/restart.md)) |

How long those 13 had run before they were stopped: 7 under 30 minutes, 1 for 124 minutes, 5 for 303 minutes or more (303, 883, 1022, 1157, 4324).

What this shows and what it does not:

- **It shows** that stopping the Runtime has killed background tasks, 3 of them `manual` tasks no conversation was waiting on (one on 11-02, two on 12-10).
- **It does not show** that all 13 are this problem's doing. The `SIGTERM` stops did not come from `rind agents stop`; the one on 12-17 was the user's informed `--all`; and the host log cannot tell an explicit stop from the automatic replacement of an outdated host (section 9②).
- The production host log (`~/.rind/runtime/runtime.log`) has 18 stops in all: 13 `SIGTERM`, 4 `shutdown`, 1 `superseded`, 0 `idle_timeout`. The machine was last booted on 10-15, so the `SIGTERM` stops are not reboots; nothing in the code sends `SIGTERM` to the host, and where they come from is unknown.

The task records on disk cannot be the basis of the judgment: at scan time 8 tasks had a record that is not terminal, and for 6 of them (started between 10-13 and 12-14) the process is long gone; only the record was never closed. That is why this change asks the worker's own table of processes and reads no journal.

## 3. Cause

"Busy" was computed in three places, each its own way, and each counting only "a conversation is waiting for a result":

- The host's `busyCount()` (`runtime/src/client/shared-server.ts`): a turn is running, or a conversation waits on an `on_exit` task.
- The management service's `workload().working`: the running runs it has on record.
- The command line's fallback path reads the `busy` of the first.

A `manual` task is for servers and watchers (the tool says: Use notify=manual for servers/watchers); by design it never resumes the conversation, and it is for the model to look at itself. No conversation waits on it, so none of the three counts it. But the task's process belongs to the worker, and when the worker stops, the process is gone.

## 4. Constraints: what is not touched

- The meaning of `--all` is unchanged: the user asked for everything to stop, tasks are terminated as before and recorded as before.
- When it refuses, it stops nothing. When it cannot tell, it stops nothing either.
- The `ifIdle` and `restart` branches of `serviceShutdown` are untouched. `restart` replaces the management service only and keeps the Runtime.
- No bookkeeping on the host (task events go only to connections subscribed to that conversation, so the host never sees a conversation without a window), and no reading of task records on disk.
- `busy` in `runtime/info` is unchanged. Replacing an outdated host, the idle exit and others read it; changing it would change them too (left to section 9).
- Nothing is started: a worker that is not running is not started to be asked, and neither is a host.

## 5. Design

### 5.1 Rules

1. A new Runtime request, `rind/tasks/running`, answering `{ tasks: [...] }`: the tasks the worker is running in the background right now, meaning "handed off to the background" and "not in a terminal state", whatever their `notify`, across every conversation. Each is in the shape `rind/task/list` gives, without `pid` or the other private keys. Parameters are refused. Local clients only (it is in `localOnlyRuntimeMethods`).
2. The host, asked: a worker that is running is asked in turn; a worker that is not running is answered for with `{ tasks: [] }`, and is not started.
3. Whoever asks (the management service, the command line) handles three outcomes:
   - No host running: 0 tasks.
   - The host answered: the count it gave.
   - The host is up but did not answer (nothing within 10 seconds, or an answer of another shape): "cannot tell", taken as busy.
4. The management service's `serviceShutdown` (without `stopAgents`): it goes through only when the service has no run **and** the Runtime has 0 background tasks. Otherwise `SERVICE_BUSY`, and nothing is stopped. With `stopAgents: true` it does not ask and stops.
5. The command line's fallback path, likewise.

### 5.2 What the user sees

With the management service up, the refusals (`SERVICE_BUSY`):

- Runs only: `N agent(s) is/are still working. Wait for them, or stop all agents.` (same words as before)
- Background tasks only: `N background task(s) is/are still running. Wait for them, or stop all agents.`
- Both: the two joined with ` and `.
- The Runtime did not answer: `The Runtime did not say whether background tasks are still running. Nothing was stopped.`

The error details carry one more field, `background_tasks`: the count, or `null` when it cannot tell. On success (without `--all`) the result carries `background_tasks: 0`; with `--all` nothing is asked and the result has no such field.

With no management service up, the command line exits with code 1 and the same words (first letter capitalized) followed by ``Run `rind agents stop --all` to stop them too.``; `--json` gives `{ stopped: false, working, background_tasks }`. When nothing runs (`working === 0`, 0 tasks) the output is the same as before, word for word.

The help text now reads: `stop [--all]    stop background services when idle; --all also stops running agents and background tasks`.

### 5.3 Where

| Place | What changed |
| --- | --- |
| `runtime/src/protocol/runtime-protocol.ts:69`, `:139` | the method name `rind/tasks/running`; added to `localOnlyRuntimeMethods` |
| `runtime/src/server/protocol.ts:69` | the constant `RIND_TASKS_RUNNING` |
| `runtime/src/server/dispatcher.ts:451` | worker side: answers `shellTools.runningTasks()`; refuses a request with parameters |
| `runtime/src/infrastructure/tools/shell-tools.ts:1076`, `:1874` | `ProcessSupervisor.runningTasks()`: the "handed off and not terminal" records of the process table, in the shape of `rind/task/list` |
| `runtime/src/client/shared-server.ts:526` | host side: asks a running worker, answers for one that is not running; validates the parameters itself |
| `runtime/src/client/shared-runtime.ts:544` | exports `runningBackgroundTasks()`, which turns "is there a host, did it answer" into `{ count, unknown }`. The one function the service and the command line share |
| `agent-management/src/ipc.ts:389–406`, `:500` | `serviceShutdown` asks before it stops; `stillWorking()` words the refusal |
| `frontend-cli/lib/agents-commands.js:15`, `:170–185` | the help text; `stopRuntimeAlone` asks before it stops |
| the import in `frontend-cli/lib/agents-commands.js` | `runningBackgroundTasks` imported |

### 5.4 Docs kept in step

- [Restart guide](guide/restart.md): the pre-check paragraph now names the listing's third blind spot (`background=` holds no `manual` task) and the exception at the switch that installs this change; step 4 lists all three refusals.
- [Agents management](agents-management.md): the `rind agents stop` paragraph and the "Stop everything" row say that background tasks count and that a Runtime which does not answer is taken as busy.

## 6. Tests

All through the real entrypoints: a real shared Runtime with a fake model, a real `serviceShutdown`, the real command `rind agents stop`, records written by the real `JsonlSessionStore`. A background task is a placeholder command that exits when a file appears, and both `notify` kinds are covered.

| File | Tests | What they check |
| --- | --- | --- |
| `runtime/test/tasks-running.test.js` | 3 | background tasks of both `notify` kinds are listed and a command that finished inside the turn is not; the fields are those of `rind/task/list` with no private key; the list empties as tasks end one by one; a host whose worker is not running answers nothing and starts no worker; parameters are refused; no host means 0, a host that is up and cannot answer means "cannot tell" |
| `agent-management/test/ipc.test.js` | 3 (one with two subtests) | for `manual` and for `on_exit`: `serviceShutdown` answers `SERVICE_BUSY` while the Runtime runs the task, with the words and `background_tasks`; the same request goes through once the task has ended; with `stopAgents` the task's record is `cancelled` / `Worker shutting down`; a Runtime that does not answer stops nothing, and `stopAgents` still stops |
| `frontend-cli/test/agents-commands.test.js` | 3 | with no management service: refused, exit code 1, the words, `--json`; the same command stops once the task has ended; `--all` stops and the record says why; a Runtime that does not answer stops nothing |

The tests were written first and run on the old code: `serviceShutdown` without `--all` went straight through to a Runtime running a background task (`Missing expected rejection`); the problem reproduced.

Broken on purpose, to see that the tests are not empty (restored and checked after each time):

- The task count dropped from the management service: in `ipc.test.js` the "refuses while the Runtime runs a background task" test (both subtests) and the "did not say" test turn red, all else green.
- The task count dropped from the command line: the 2 corresponding tests in `agents-commands.test.js` turn red.
- The Runtime made to report no task ever: the first test of `tasks-running.test.js` turns red.

The full suites of the three packages (2026-12-18):

| Package | Tests | Pass | Fail | Cancelled | Skipped |
| --- | --- | --- | --- | --- | --- |
| runtime | 191 | 189 | 0 | 0 | 2 (deep tests, off by default) |
| agent-management | 132 | 131 | 1 | 0 | 0 |
| frontend-cli | 826 | 817 | 0 | 8 | 1 |

Two places are not caused by this change but are recorded as they are:

- `agent-management/test/rind.test.js`, "a leader conversation delegates work and the delivery returns as its own turn", fails with `environment context missing Git Repository status`.
- `frontend-cli/test/cli-input-actions.test.js`: 8 of 12 cancelled with `Promise resolution is still pending but the event loop has already resolved`.

Both give the same result 3 times out of 3 when run alone, and the same on the commits before this change (a temporary directory was checked out at `587ffb5d`, before item 1, and at `9b9c9bfa`, and both were run). The cause was not looked into; it is outside this change.

## 7. Shipping

- Touches runtime and agent-management (to be built) and frontend-cli (plain JS, no build). Ships with [item 1](REQ-20261218-Clamp-Wait-Range.md).
- **The switch that installs this fix is not protected by it.** Step 4 of the restart guide runs the new command line, but at that moment the management service and the host still run the old code; the old service decides, and it counts no background task. So there is one more check before the switch: a task counts as running only when its record is not terminal *and* its process is alive. Checked at noon on 2026-12-18: 2, both `on_exit` (started 09:22 and 11:25 local), no `manual` one. To be checked again at switch time.
- Between the build and the stop, it used to be necessary to run no `rind` command, not only to open no new conversation window: `rind run`, `rind agents` and renaming all compare fingerprints, and a client from before 2026-12-21 replaced an old host that was not busy and had no window attached without asking about background tasks (the reason is in section 9②). From that build on the client asks the old host what it runs first and keeps it while a task runs, and keeps it as well when the host cannot answer, which every earlier host cannot; so the rule protects nothing any more and is kept only as advice for an installation that has not reached that build (see [What Ends a Background Task](REQ-20261221-What-Ends-A-Background-Task.md)).
- To look back at after shipping: the next time a stop without `--all` is refused with `background task(s) are still running`, check against the task records that what it names is indeed running.

## 8. Risks

- One more question before stopping. Fast when the Runtime answers; at most 10 seconds when it is up and silent, then a refusal.
- A new management service with an old host (Restart to load the update on the page replaces the service only; the Runtime keeps the old code): the old host does not know the question, so every stop without `--all` is refused with "the Runtime did not say". Use `--all`, or wait until the host is replaced too. The same goes for the automatic replacement of an outdated host: one that cannot answer is not replaced, and the Shared Runtime row on the page says that this version cannot say what it runs (from 2026-12-21).
- A worker that is up but hung: refused; `--all` is needed.
- Processes outside the worker's table (orphans left by a worker that was killed outright) are not covered by the question.

## 9. Left to the user while drafting

① **Whether to approve shipping both items to rind.**

② **Four more automatic judgments that likewise count only "a conversation is waiting"; whether to change them too.** None is changed here.

- **Automatic wrap-up (two places)**: `runtime/shutdown { if_idle: true }` (sent by `rind run` for the host it started itself; sent by the management service only when it closes with the reason `shutdown` and the host is one it started, never on its idle exit); the host's own idle exit (15 minutes by default) and `stopWhenIdle`. Changed, a `manual` task that never ends (a dev server, say) would keep the host up for good. The production host log has 0 `idle_timeout` stops, so there is no hurry. Recommended: leave them for now. **Decided on 2026-12-21: not changed**, so as not to leave orphan processes and zombie hosts; the text is aligned with the facts instead.
- **Automatic replacement of an outdated host (one place, new finding)**: `checked()` in `runtime/src/client/shared-runtime.ts`. After a build, opening a conversation window stops the old host and starts a new one when the old one is "not busy" and no conversation window is attached to it. "Not busy" is the very count that misses `manual` tasks. Every `rind` start carries `repoRoot` (`frontend-cli-implementation.js:88`), so the path is live in production; the user asked to stop nothing, and tasks are ended all the same. The host log cannot tell which `shutdown` was this one. **Recommended: change it**, by asking `rind/tasks/running` once more before replacing and not replacing when there is no answer. It is also why section 7 says to run no `rind` command between the build and the stop. **Changed on 2026-12-21**, see [What Ends a Background Task](REQ-20261221-What-Ends-A-Background-Task.md); the verification record is `TempData/rind自动停止判断核实与风险分析-20261218.md`, and the production instance is the replacement on 11-02 at 16:07, which ended a `manual` task that had run for 3 days.
- **`rind update` (one place, new finding, not reachable in production)**: `quiesceBackgroundServices` in `frontend-cli/lib/update.js` reads `busy` from `runtime/info` directly when there is no management service. It applies to npm and portable installs only; a source checkout returns before reaching it. Recommended: record it as its own item; no hurry.

③ **Whether to go on with item 3 of section 5 of the shared issues list (recording why a failure happened).**
