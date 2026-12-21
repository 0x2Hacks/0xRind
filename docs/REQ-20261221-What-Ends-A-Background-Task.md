# RindTest: what ends a background task, the four automatic judgments verified and decided (2026-12-21)

> Status: implemented, not shipped. The code (an outdated Runtime is asked before it is replaced) and the texts and docs are changed; it ships with `e758a538` at the next restart of production. It takes up the four judgments that [the previous request](REQ-20261218-Agents-Stop-Counts-Background-Tasks.md) left to the user in section 9②; the verification record is `TempData/rind自动停止判断核实与风险分析-20261218.md`, and every number here comes from it.

## 1. The problem

When the worker of the shared Runtime stops, every background task it owns is cancelled, and the task record says `cancelled / Worker shutting down`. So "is a task ended" is the same question as "does the host stop". Three automatic paths stop the host, and all three use the same definition of busy (`busyCount()`: a turn is running, or a conversation waits on an `on_exit` task), which does not count a `notify: "manual"` task, the very kind the tool description asks for on servers and watchers.

The product text disagreed with the code as well: the page and the docs said that after leaving, agents, tasks and the shared Runtime keep running until you stop them here; the code keeps that promise for `on_exit` tasks only.

What has happened in production (read-only counts):

- Idle exit: **0 times** in two months.
- Automatic replacement: **at least once** (11-02 at 16:07:30), which ended a `manual` task that had run 259,430 seconds (about 3 days) since 10-30.
- Of more than 330,000 tasks, 17 have `Worker shutting down` as their last record, 3 of them `manual`.

The total is small. But in the replacement the user had asked for nothing to be stopped and lost a task all the same, and the host log cannot tell which path it was (every one of them is logged as `reason=shutdown`).

## 2. The four judgments and what the verification found

| # | Path | When the host stops | For a `manual` task | How it was verified |
| --- | --- | --- | --- | --- |
| ① | `runtime/shutdown { if_idle: true }`: sent by `rind run` for the host it started itself; sent by the management service when it closes with the reason `shutdown` and the host is one it started (its idle exit never touches the host) | No other non-observing connection, not busy | Ended. A task started by `rind run` in a fresh environment lived 44 ms; a host that was already running, with a task of another conversation, is left alone | Experiment with the real `rind run` |
| ② | The host's idle exit (15 minutes by default, `RIND_RUNTIME_IDLE_TTL_MS`) | No non-observing connection, not busy, for one full period | Ended. **15 to 30 minutes** after the last window closes: when the management service times out first, its disconnect resets the host's clock | Experiment with the period cut to 3 seconds |
| ③ | Replacing an outdated host (`checked()` in `shared-runtime.ts`) | The old host is not busy and no window is attached | **Ended at once.** In the experiment the task had run 855 ms, and the log keeps `reason=shutdown` only | Experiment, plus 1 production instance |
| ④ | `rind update` without a management service (`quiesceBackgroundServices` in `update.js`) | Reads `busy` from `runtime/info` | Would end it, but it applies to npm and portable installs only; a source checkout returns before reaching it | Reading the code and an experiment; unreachable in production |

An `on_exit` task is protected in all four (①②③ have the experiment as a control, ④ is from reading the code): a conversation waits on it, so the host does not stop.

## 3. The decision (2026-12-21)

- **Do B (③)**: ask `rind/tasks/running` before replacing an outdated host; keep it while a task runs or when it does not answer, and say why on the page. It is the one with a production instance, the one most worth closing, and a small change.
- **Do A (the texts of ①②)**: the behavior stays, the texts are aligned with the facts: `rind run` ends the `manual` tasks of a Runtime it started itself when it exits, and the bounds of the idle exit are written out.
- **Do not do C (①②)**: do not count a running `manual` task as busy. A long-lived server would then keep the host up for good and a server started by a one-shot run would outlive it, which is exactly what the 15-minute exit and the wrap-up of `rind run` exist to prevent; it would leave orphan processes and zombie hosts.
- ④ is unreachable in production; recorded only.
- Shipping: `f3ab4bd3`, `e758a538` and this change do not ship on their own; they go together at the next round.

## 4. Changes

### 4.1 B: ask before replacing

- `checked()` in `runtime/src/client/shared-runtime.ts`: when the old host is not busy and no window is attached, it asks `rind/tasks/running` first (added by `e758a538`). A task running, or no answer (`unknown`): the host is not replaced, and the connection carries `stale = { reason: "tasks", pid, busy, attached, tasks, unknown }`. Neither: replaced, as before. A turn running or a window attached: kept as before, with the reason `busy`, and not asked.
- A connection with `start: false` (what the management service attaches with, `attachHost(false)`) used to skip the comparison altogether, so the page's "update waiting" could only come from a connection allowed to start a host. It now compares too, but only **reports and replaces nothing**: `busy`, `tasks` or `idle`; a host that does not answer `runtime/info` is used as it is, neither taken over nor ended.
- `serviceInfo` in `agent-management/src/ipc.ts`: `runtime.stale` passes the object above through instead of a boolean. The reason used to be fixed for good: `checked()` decides it once, when the service attaches, and the service attaches when the first new client appears, usually while windows are still open, so the page said `busy` until the host was gone and never came to say what it runs (found after B was committed, on 2026-12-21). It now follows the host as it is, on every request: `runtime/info` reports a turn running or a window attached → `busy`; otherwise the host is asked what it runs, in passing (`askingTasks`, one question in flight, never waited for) → `tasks` while it runs any or does not say, `idle` once none does. The answer shows from the next request on, and `serviceInfo` still answers at once. Nothing is decided here: every new connection runs `checked()` again and a stop asks the host afresh, so an old reason delays an update at worst and ends no task.
- The page (`frontend-cli/lib/agents-model.js`, `agents-detail.js`): the Shared Runtime row carries `held` (reason `tasks`, and `unknown` or `tasks > 0`) and `idle` (reason `idle`). Its panel says why the update waits: "the current version stays while N background task(s) run", "…because this Runtime cannot say what it runs", "updates at the next Rind start" (nothing holds the host) or "updates when every window has closed" (a window or a turn); for the first two it also says what loads the update (the next Rind start once none runs; stopping the background services). The row's `note` is unchanged, so that "0 running" and "N background task running" are not shown side by side.

### 4.2 A: the texts aligned with the facts

| Where | What changed |
| --- | --- |
| The `bash` tool description (`runtime/src/infrastructure/tools/shell-tools.ts`) | One sentence added: the worker ends with the Runtime, when a one-shot command (`rind run`) that started it exits, and 15 to 30 minutes after the last window disconnects if no turn runs and no conversation waits on a task; a `manual` task does not keep the Runtime up |
| The `rind run` help (`frontend-cli/lib/one-shot.js`) | One sentence added: background tasks the prompt starts (`notify=manual`) end when the command exits, if the command started the shared Runtime itself |
| The Agents › Background panel (`frontend-cli/lib/agents-detail.js`) | "Agents, tasks and the shared Runtime keep working until you stop them here" became: agents keep working until you stop them here; the shared Runtime stops 15 to 30 minutes after the last window closes, and a task nothing waits on ends with it |
| `docs/agents-management.{md,zh-CN.md}` | The "Leave Rind" row, the Background page paragraph and the sentence that agents, tasks and the shared Runtime run in the background; a bullet for background tasks in the Runtime in the update section. The English "A Runtime that is still observed by the management service … is never replaced" is corrected: an observing connection is not a window, and such a host is replaced while idle |
| `docs/guide/background.{md,zh-CN.md}` | A new section on how long a background task runs |
| `docs/guide/restart.{md,zh-CN.md}` | Thing 2: from this build on, a `rind` command run between the build and the stop ends no background task; step 0: the third blind spot, and a read-only check that works whatever the build (the worker's child processes); step 4: on the first switch to these builds the old host does not know the question, so `--all`. Step 4 once more (2026-12-21, found while verifying the batch): leaving the page and opening it again is not a restart, but what stays old is the shared Runtime and its worker, since a management service from the old build is replaced by the first new client when no agent is working |
| Section 7 and 9 of [the previous request](REQ-20261218-Agents-Stop-Counts-Background-Tasks.md) | Section 7: "run no `rind` command" holds for clients from before 2026-12-21 only; section 9: when the management service sends `if_idle` is corrected, and the decision and the 11-02 instance are recorded |

Two sentences left as they are: "ctrl+c again to leave Rind · agents keep running" and "Left Rind · N agents keep working in the background". Both speak of agents, and both are true.

## 5. Tests

All through the real entrypoints.

- `runtime/test/outdated-host.test.js` (new, 6 tests, 8 with the subtests): a real host started on another `runtimePath` (a different fingerprint), and a real conversation whose model starts a held job.
  - A `manual` task running and the window closed: the connection gets `{ reason: "tasks", …, tasks: 1, unknown: false }`, the same host stays, the task is still `running`, and the log has no `host stopped`; once the task has ended, the next connection replaces the host as before.
  - An `on_exit` task running, or the window still open: `busy`, and the host is not asked.
  - No task: replaced as before.
  - A scripted host (`runtime/info` answers an outdated build, every other method answers `METHOD_NOT_FOUND`, as a host from an earlier build does): `{ reason: "tasks", tasks: 0, unknown: true }`; it was asked exactly those two methods and never told to stop.
  - A `start: false` connection reports `busy`, `tasks` and `idle` in turn while the host is never replaced, and it does not take over a host that does not answer.
- `agent-management/test/ipc.test.js` (1 new test, extended on 2026-12-21 to follow the reason as it changes): the real `startServer`; a client's `subscribe` (which triggers `watchRuntime` and so `executionHost(false)`), sent while the conversation's window is still open. `serviceInfo().runtime.stale` reports in turn: `busy` with `attached: 1`; the window closes → `{ reason: "tasks", tasks: 1, unknown: false }`; another window subscribes to the conversation → `busy`; it closes → `tasks` again; the job ends → `idle`. The host's pid stays throughout, and its log has no `host stopped`.
- `frontend-cli/test/agents-model.test.js` and `agents-panel.test.js`: `held`, `idle`, the four panel texts, and the new Background panel text shown whole at 28 and 46 columns.
- `agent-management/test/ipc.test.js` (1 more test, added while verifying the batch on 2026-12-21, for the first switch): the real `startServer` attached to a scripted host from an earlier build, which answers `runtime/info`, `runtime/observe` and `runtime/sessions` and refuses everything else, as the production host `184a414a` does to `rind/tasks/running` (its worker answers `MethodNotFound` at once). `serviceInfo` reports `{ reason: "tasks", tasks: 0, unknown: true }` on every look and asks again each time without waiting; `serviceShutdown` without `stopAgents` is refused (`background_tasks: null`); the host is never told to stop, not as the service goes either. Mutations in the build output: a stop that lets `unknown` through fails it ("Missing expected rejection"); a `serviceInfo` that no longer asks such a host fails it (no question reaches the host).
- Mutations: with the question dropped from `checked()`, 3 runtime tests and the service test fail; with the `start: false` connection allowed to replace, 2 runtime tests fail; with `serviceInfo` passing a boolean, no longer asking, asking only while the reason is already `tasks`, or no longer going back to `busy`, the service test fails; with the `idle` text put back to the old one, the panel test fails.
- Found while verifying the batch (2026-12-21): the "refuses to stop while the Runtime runs a background task" test of [the previous request](REQ-20261218-Agents-Stop-Counts-Background-Tasks.md) ended as soon as `serviceShutdown` had answered `stopping`, and its first hook removed the home while the service was still writing its last records into it. That is a race in the test, seen 8 times in 8 runs on a loaded machine, on the build before this fix as well; the test now waits for `onShutdown` and checks that the stop went through.
- The full suites of the three packages, run again on the final build (2026-12-21, after the P2 fix and the test added above), against the baseline with the same failing tests as before: runtime 199 tests, 0 failures (the 2 opt-in tests needing `RIND_DEEP_WAIT` are skipped there, and were run on their own with it: 4 of 4 in 684 s, the hand-off after 60.1 s and each clamped wait 300.0 s); agent-management 134, the 1 known failure (`/tmp/.git`: "environment context missing Git Repository status"); frontend-cli 829, 0 failures, the 8 known hanging and cancelled tests (`cli-input-actions.test.js`, since `e6dcf2ff`, a file this batch does not touch) and 1 opt-in soak test skipped (`RIND_LONG_WAIT_SOAK`, not run).

## 6. What to know at the switch

1. **The host to be replaced this time (`184a414a`) does not know `rind/tasks/running`.** The new code connects to it, gets no answer, and keeps it; the Shared Runtime row on the page says "this Runtime cannot say what it runs". So it is not replaced with the new one on its own, and every stop without `--all` is refused ("The Runtime did not say…"). Look at the worker's child processes as in step 0 of the restart guide first, then use `--all`.
2. **A `rind` command run between the build and the stop ends no background task any more.** The new client asks the old host before it decides, and keeps it when it does not answer. The old rule of the guide, to run no `rind` command in between, holds for clients from before 2026-12-21 only.
3. **The host's own idle exit is unchanged.** 15 to 30 minutes after the last window closes, if no turn is running and no conversation waits on a task, the host still exits and a `manual` task still ends with it. That is ②, and the decision is not to change it.
4. **Later updates are covered by B**: a Runtime that still runs background tasks is not replaced, and the page says why and how many; once none runs, the next Rind start loads the update.
5. To look back at after shipping: the host log still cannot tell which path a `shutdown` was (item 3 of section 5 of the shared-issues list, recording the reason of a failure); not done in this round.

## 7. Not done

- C, for the reasons in section 3. If a server is to stay alive for good later on, that takes a decision at the product level (an explicit "keep" flag, say), not changing three judgments to count `manual`.
- ④: `rind update` is unreachable in production and was not changed.
