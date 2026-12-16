# RindTest: Long Waits on `notify=manual` Tasks — Problem Archive and Safety Nets (2026-12-16)

> Status: Tier 1 (observation) is implemented and tested, and is committed locally in the RindTest repository together with this document; not pushed, not deployed, not shipped — shipping is a separate decision. The six interface decisions were settled on 2026-12-16; see section 6. Tiers 2 and 3 have not started, and their sections are still proposals. Of the three parts of deep verification, part 1 (the whole chain, real, all three parts together) and part 2 (a slower pace, a longer run) are done and part 3 is not; see section 7.

## 1. The problem

A delegated member calls `task_control(action="wait")` on the same `notify=manual` background task again and again inside one turn. Each hop lasts up to 300 s; the loop runs for dozens to hundreds of hops and holds the turn for hours.

Trigger (evening of 2026-12-15): an assignment treated "wait until a condition holds" as the deliverable. The member wrote a bounded polling script, started it with `manual`, and from then on could only collect the result with a blocking `wait` inside the turn.

## 2. Evidence

Scope: under `/home/wesley/.rind/sessions`, sessions named `20261001` or later with at least one real `manual` start (a `bash` call whose `args.notify === "manual"` and whose output carries a task id): 526 sessions. Their `tool_calls.jsonl` and `tasks.jsonl` are read; only tasks that really went to the background are counted. Scanned 2026-12-16 11:10 (UTC+8). The `on_exit` column is not the full population; it is a comparison sample drawn from the same sessions.

| Metric | `on_exit` (same-sample control) | `manual` |
|---|---|---|
| Tasks | 7089 | 1897 |
| Never waited on | 29.8% | 26.9% |
| `wait` calls per task P50 / P90 / P95 / P99 | 1 / 6 / 8 / 22 | 1 / 10 / 18 / 48 |
| Waited on ≥11 times | 173 (2.4%) | 179 (9.4%) |
| Waited on ≥30 min | 35 (0.5%) | 33 (1.7%) |
| Waited on ≥60 min | 9 | 14 (0.7%) |
| Total time spent waiting | 212 hours | 120 hours |

- **Concentration**: in the `manual` lane, tasks waited on ≥11 times hold 58% of the wait calls, and tasks waited on ≥30 min hold 30% of the waiting time.
- **`manual` is not a server lane**: of the 1897 tasks, 1485 completed (78.3%), 155 were cancelled, 139 timed out, 113 failed, 2 were lost, 3 are still running (0.16%). Only 5 commands look like services.
- **What the 33 "≥30 min" tasks are**: all of them are jobs that end (25 completed, 5 timed out, 2 failed, 1 cancelled). For 30 of them the model got the result while sitting inside a `wait`. Median job lifetime: 60 minutes.
- **One turn**: in the 7 longest cases the task was started in the same turn, and no real user input arrived between the start and the last wait.
- **That evening's sample**: session `20261215_190236_317a384c`, `wait_r3_gate.py --bound-min 150`. One task was waited on 25 times for 122 minutes, another 17 times for 84 minutes. Both tasks ended `failed`, with lifetimes of 150 and 90 minutes.
- **Cost of one round trip** (`latest_sampling_usage` in that session's `meta.json`): input 96,844, of which 95,680 hit the cache (98.8%); output 932. The session had already compacted twice and sat at 48% context. Each interaction leaves two rows in the context, about 300 tokens (rough estimate).

## 3. Cause

Not a recent regression. It is the design product of an upstream fix on 2026-09-22.

| Date | Commit | What it added |
|---|---|---|
| 09-22 | `b6459d60` feat(shell): unify managed execution and explicit task control | `task_control` and its `wait` |
| 09-22 | `41bd51cd` fix(tasks): finalize process ownership delivery and bounded recovery | First appearance of "do not repeatedly poll", "Use `notify="manual"` for servers/watchers" and "no independent daemons" |
| 10-16 | `c99a152f` fix(shell): … clarify task wait | The runtime hint "or end your turn and rely on notify=on_exit", regardless of notify |
| 10-29 | `7f3d181e` feat(runtime): implement native TypeScript runtime kernel | The above ported unchanged into the TS kernel |
| 12-15 | `332f89fe` (Commit 20) | `wait_ms` cap 60000 → 300000; `WaitBudgetExceeded` on `on_exit` tasks |

The original wording in `41bd51cd`:

> The default `on_exit` policy delivers completion without model polling and can continue an idle session. Use `manual` for services/watchers.

Ruled out: Commit 20 (it only changed the hop length); this week's branch commits; Plan-Guard (of the 20 heavy-wait sessions from 12-07 to 12-14 only 3 ever showed it, and in 1 of those only before the loop).

## 4. Constraint: do not break the feature

The design exists so that agents do not interact with background tasks all the time. It works in production, and these are the parts to protect:

- Automatic continuation after an `on_exit` task exits: the model does not sample while waiting.
- Blocking `wait` instead of polling: for `manual` tasks never waited on, `read` calls per task are P50 0 and P90 1.
- `manual` never wakes the session and never holds a request.
- 300 s per hop: waiting round trips drop from 60 to 12 per hour.

So these changes are **not made**: rewriting "servers/watchers" in the `bash` description; adding a description to the `notify` parameter; changing the runtime hint globally. All three apply to every start.

## 5. Plan

### 5.1 Shared base (all three tiers)

Implemented.

- `ProcessRecord` ([shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts) `:329`; the two fields at `:358-359`) gets two in-memory fields, `wait_timed_out_ms` and `wait_timed_out_count`. Both lanes count, accumulated per task.
- The wait branch of `taskControl` (`:1018-1041`) adds the time this call really blocked when `waitRecord` returns `yield_timeout` (`:1033-1035`). A wait that returned because the result arrived does not count. The existing `wait_timeouts` and budget checks (`:1019-1021`, `:1036-1037`) stay as they are.
- The threshold constant `LONG_WAIT_MS` (`:321`), default 60 minutes. Where it can be set: the `ProcessSupervisor` constructor (`:588`), the `ShellTools` constructor (`:1617`), the `RuntimeWorker` construction option `longWaitMs` ([worker.ts](../runtime/src/server/worker.ts) `:229-230`, `:252`), and the environment variable `RIND_LONG_WAIT_MS` (`:195-200`). Anything that is not a positive number is ignored, following the precedent of `RIND_RUNTIME_IDLE_TTL_MS` ([shared-server.ts](../runtime/src/client/shared-server.ts) `:57`); the shared Runtime starts workers as child processes, so the variable reaches them by inheritance. Production leaves it unset, which is 60 minutes.
- Both lanes count, but only a `manual` task can reach the threshold: the budget rule refuses an `on_exit` task's third timed-out wait (`WAIT_TIMEOUT_BUDGET = 2`, `:313`, `:1019-1021`), so it accumulates at most 2 hops, 10 minutes, in its life. The 9 `on_exit` tasks waited on ≥60 min in section 2 were all started on 2026-12-12 or earlier, before that rule. The code does not special-case the lane; if the rule changes later, the observation still holds.
- Nothing is persisted (a Runtime restart resets the counters), no schema change, no wording change, and behavior below the threshold is byte-for-byte unchanged.

### 5.2 Tier 1: observation

Implemented. Goal: a person can see it. Nothing the model sees changes.

The data takes one path: the Runtime writes tasks past the threshold into the live table through one new event, `long_wait_changed`; the shared Runtime pushes it to agent-management inside `sessions_changed`, which passes it through untouched; frontend-cli derives the display itself. The member's status value stays `Working`: there is no new status; filters, sorting, `teamStatus`, `branchStatus`, `statusOk` and `STATUS_FILTERS` are untouched, and the row model only carries one more `longWait` property, with the renderer deciding how to draw it. Any surface that was not updated keeps showing `Working` and never falls back to `Idle`.

> Difference one from the first idea: the plan was to record `longWait` on the run through the `session/replay` reconcile. Checking the code showed that the Background page reads the live table, not the reconcile. It also showed that `background_wait` only ever holds `on_exit` tasks by design ([execution.ts](../runtime/src/server/execution.ts) `:424`), so a `manual` task being waited on is never in it, and a timed-out `wait` hop emits no event at all. Hence a field on the live table, and no logic change left in agent-management.
>
> Difference two: `long_wait_changed` **must** be on the `OBSERVE_EVENTS` whitelist ([runtime-protocol.ts](../runtime/src/protocol/runtime-protocol.ts) `:247-264`, the entry at `:257`). The shared Runtime only lets whitelisted events through for a session nobody subscribes to ([dispatcher.ts](../runtime/src/server/dispatcher.ts) `:1928`, shared-server.ts `:202`), and the session of a member held in a wait loop is exactly the kind nobody has open. Off the whitelist, the feature is dead in a real deployment. This was checked by mutation: with the whitelist entry removed, the real-path test goes red.

| Where | Change |
|---|---|
| `shell-tools.ts` | See 5.1. Plus a read-only query `longWaitingTasks(sessionId)` (`:1048`): this session's tasks that are still running and past the threshold, as `{task_id, waited_ms, timed_out_waits, command}`, longest first |
| execution.ts `:83-91`, `:315-410` | The state machine. `longWaitPublished` holds the last report the live table actually received, `longWaitSetAside` the sessions set aside, `taskControlCalls` whether each requested `task_control` call is a wait, and `publishLongWait` emits the event |
| Hooks in execution.ts | `trackLongWait` (called from `updateLiveEvent`, `:806`): a `task_control wait` lifts a set-aside label when it is requested (`:380`) and recomputes when its `tool_result` arrives; the other `task_control` actions (`list` / `read` / `cancel`) change nothing (`:393`); any tool call that is not `task_control`, and the turn ending (completed / failed / cancelled), set it aside. `taskChanged` (`:308-311`): recompute when a task changes; a task that ended takes its wait with it. The pump's delivery point (`:505-511`) and its resync branch (`:526-527`). Session release drops the records (`:1466`, `:1503`) |
| runtime-protocol.ts `:257` | `OBSERVE_EVENTS` gains `long_wait_changed` |
| [live-sessions.ts](../runtime/src/client/live-sessions.ts) `:11-17`, `:32`, `:233-243` | `LiveLongWaitState`; `LiveSessionEntry.longWait?: … \| null`; one new branch in `event()`: a report for a turn that is not running is dropped as late, unchanged content does not call `changed()`, and `updatedAt` is not touched. Cleared when the turn ends (`:264`), in `settle` (`:175`) and in `reset` (`:163`) |
| worker.ts `:195-200`, `:252` | The `longWaitMs` option and `RIND_LONG_WAIT_MS` |
| agent-management [projection.ts](../agent-management/src/projection.ts) `:8` | The type `LiveSession` gets an optional `longWait` field. [service.ts](../agent-management/src/service.ts) `:561` already puts the live table into the snapshot as is, and [ipc.ts](../agent-management/src/ipc.ts) `:173-177` already receives `sessions_changed`; the reconcile trigger list at `:181` does not include the event; neither changes |
| frontend-cli [agents-model.js](../frontend-cli/lib/agents-model.js) | `longWaitOf` (`:48`), `waitLabel` (`:54`). `teamSessions` (`:117`) puts `longWait` on a conversation; `sessionRow` (`:135-139`), member rows (`:195-199`) and `backgroundRows` (`:559`; the value at `:570-574`) carry it out only while `status === "Working"`. `onlyWaiting` (`:291-299`); `teamSummary` (`:301-308`) leaves a member that is only waiting out of `working` and adds `waiting` |
| frontend-cli [agents-view.js](../frontend-cli/lib/agents-view.js) | `WAIT_GLYPH`, `waiting`, `waitWord` (`:29-31`); glyph and right column of member rows, session rows and Background rows (`:74`, `:82-83`, `:95`, `:101`, `:110`, `:137-138`) |
| frontend-cli [agents-detail.js](../frontend-cli/lib/agents-detail.js) | The state line, the `Waiting` fact and one hint (`:14-17`; used for members `:77-92`, sessions `:111-114`, live rows `:127-135`) |
| frontend-cli [agents-keys.js](../frontend-cli/lib/agents-keys.js) `:36` | One more legend line for `◔` |

Unchanged: `session/replay`, agent-management's `ipc.ts` / `service.ts` / `model.ts`, `background_wait`, the top bar, Inbox, and the rows of the Manager and Independent pages (`managerRows`, `independentRows`).

Refresh cadence (as implemented):

- One event when the threshold is crossed; then one each time a timed-out wait ends, so one hop apart (5 minutes at most); one empty report to clear.
- One report queued per session at a time, and a new one replaces the old (the `queueTaskEvent` key is `${sessionId}:long_wait_changed`, `:465`), so the live table is never told a state that was already over when it left.
- `longWaitPublished` is updated when the pump delivers (`:505-511`). A report squeezed out by the 128-entry queue cap is sent again by the existing resync branch (`:526-527`); that branch only runs once the queue is empty, so it does not loop.
- Each is one event; agent-management does not reconcile because of it. Below the threshold this path emits nothing (`:339`: nothing published, nothing on its way and nothing to show returns at once).

Clearing rules (as implemented):

- Any tool call in the session that is not `task_control` clears it, set aside until the session's next `task_control wait`.
- A `task_control` action that is not a wait (`list` / `read` / `cancel`) changes nothing: it neither brings a cleared label back nor clears a shown one. A call this process never saw requested is taken for a wait, so a long wait is never hidden by a missed event.
- A wait lifts a set-aside label as soon as it is requested, because from then until its result the turn really is waiting; the result recomputes with the new total.
- The turn ending (completed / failed / cancelled) clears it.
- A task that ends takes its wait with it; once the session has no task past the threshold, the report is empty.
- The minutes shown do not tick between hops; they lag by at most one hop.

The interface effect is in section 6.

### 5.3 Tier 2: a way out

Not implemented. Goal: past the threshold, tell the model the truth and offer an action that switches lanes in place. If the model never calls it, nothing changes.

| Where | Change |
|---|---|
| Wait branch of `taskControl` in `shell-tools.ts` (`:1018-1041`) | New `action === "watch"`: when the task has not ended and `notify` is not `on_exit`, set `record.notify` to `"on_exit"` and `save(record, { notify: "on_exit", lane_switched: true })` |
| `shell-tools.ts` tool description (`:1879-1896`; the `action` enum at `:1885`) | Add `"watch"` to the `action` enum and one sentence to the description (a schema change visible everywhere) |
| `shell-tools.ts` wait branch (after `:1041`) | When `manual` and past the threshold, put `long_wait` into `meta` |
| [result-normalizer.ts](../runtime/src/infrastructure/persistence/result-normalizer.ts) `projectShellForModel` (`:329-335`) | Append one sentence only when `meta.long_wait` is present |

Why one field is enough: every gate on the wake-up path reads `record.notify`, so the switch takes effect by itself and no new wake-up logic is needed. The gates: [context-manager.ts](../runtime/src/application/context-manager.ts) `:3315`, execution.ts `:424`, `:570`, `:713`, [turn-runner.ts](../runtime/src/core/turn-runner.ts) `:1231`, shell-tools.ts `:1019-1021`.

The sentence to append (draft):

> You have waited 32 min on this task over 7 timed-out waits. It was started with notify=manual, so it will not resume this session by itself. To be resumed when it exits, call task_control (action watch, task_id X) and end your turn. You can also keep waiting as before.

Limit: only tasks started in the current turn are switched (`origin_turn_id` against the current turn). A task started in an earlier turn would trigger a continuation after the request ends, by which time the member's run is over; how agent-management handles such a late continuation has not been verified.

After the switch the `on_exit` budget rule applies: 2 more timed-out waits and the wait is refused with a request to end the turn (which is now true).

Estimated benefit (order of magnitude only): the 14 tasks waited on ≥60 min total 22.9 hours (a follow-up scan on 2026-12-16 12:22; 19.1% of the lane's 120 hours of waiting), of which 8.9 hours are beyond 60 minutes. With a 60-minute threshold, about 14 hours stay busy-waiting and about 8.9 hours become zero-interaction; at today's 300 s per hop that is about 107 fewer round trips over the sample period (8.9 × 12). Counting timed-out waits only, it is 8.7 hours and about 104 round trips; the order of magnitude is the same.

### 5.4 Tier 3: automatic safety net

Not implemented. In the wait branch, on top of the shared base: when the task is `manual`, past the threshold and not yet switched, perform the same switch as `watch`. No schema change, no wording change; the existing "or end your turn and rely on notify=on_exit" becomes true from that moment on.

Open: whether the budget rule applies after the switch. If it does, waits are refused about 10 minutes past the threshold, with a wake-up guaranteed. If it is waived, waits are never refused and the model only gains an extra exit; that needs one more marker field.

## 6. Where Tier 1 lands in the TUI

In one sentence: **it reports and does not step in**. Below the threshold nothing on screen changes; past it, the member row and the session row swap `● Working` for `◔ Waiting 1h00`, and everything else stays as it is wherever it can. Nothing is refused, nothing is interrupted, no wait is shortened; whether to step in is the person's call.

The six decisions (settled 2026-12-16):

| # | Question | Decision |
|---|---|---|
| 1 | Threshold | 60 minutes. At 300 s per hop, the end of the 12th hop |
| 2 | Name and glyph | `Waiting` + `◔`, tone `notice` |
| 3 | Does the top bar get `◔ N Waiting` | No |
| 4 | Does Inbox list members past the threshold | No. Inbox means "waiting on you", and the member is not waiting on you |
| 5 | Does the sidebar team row get `◔ N` | No |
| 6 | Does the team row's trailing `● N` count a member that is only waiting | No: `● 3` → `● 2` |

What "only waiting" means (`onlyWaiting`, agents-model.js `:291-299`): the member's status is `Working`, every running turn it has is a long wait, and it has no starting or running run that the Runtime has not reported yet. A member waiting in one conversation and working in another counts as working.

Below are renders of the repository's real `frontend-cli/lib` (the code in this commit) through `renderAgents` at 130 columns. The team, the members and the times are a constructed example shaped after the 2026-12-15 case, not a capture of that evening: three members with one task each, eval and eng-qa both waiting in 5-minute hops for round-5 to go live, eval from 19:20 and eng-qa from 20:00. Every line's text comes from the render output; lines are only regrouped by region (top bar / left sidebar / main area / right panel), with `·` as the separator, and the space between the crumbs and the status in the top bar is collapsed.

| Where | Now | After Tier 1 |
|---|---|---|
| Top bar | `● 3 Working  ● Connected` | Unchanged |
| Left sidebar › Inbox | No entry | Unchanged. The list still reads "Nothing needs you right now" |
| Left sidebar › Background | `● 3` | Unchanged. It counts conversations that are still running |
| Left sidebar › team row | `› ● ResearchDesk  ● 3` | `› ● ResearchDesk  ● 2`. The leading glyph is unchanged; the trailing `● N` no longer counts a member that is only waiting (decision 6) |
| Main area › member row | `eval    Eval  ● Working · 1 task` | `eval    Eval  ◔ Waiting 1h00 · 1 task` |
| Main area › session row | `● Run v1 acceptance once round-5 is live   Working    1h` | `◔ Run v1 acceptance once round-5 is li…   Waiting 1h00    1h`. The trailing `1h` is still how long the conversation has been running |
| Main area › Tasks tab | — | Unchanged |
| Right panel (that member or session selected) | `● Working` | `◔ Waiting 1h50`; no callout; one more fact, `Waiting` (how many waits have timed out on its first line, then the command); one hint, "Rind only reports this and does not step in." |
| Left sidebar › Background page | `● eval — Task: … · 2h` | `◔ eval — Task: … Waiting 1h50 · 2h` |
| Help (`?`) | — | One more line in the Status group, `◔  Waiting on a task; resumes by itself` |
| Manager and Independent pages | `● Working` | Unchanged |

How it moves:

1. When the accumulated wait on one task reaches 60 minutes (300 s per hop, so at the end of the 12th hop; 20:20 in this example), the Runtime sends one `long_wait_changed`, the member row and the session row both turn `◔ Waiting 1h00`, and the team row's trailing `● 3` becomes `● 2`.
2. After that, one more event at the end of every hop and the number follows: `1h00` → `1h50` (21:10). Between hops the number does not move.
3. When the member moves on to other work (any tool call that is not `task_control`), the turn ends or the task ends, the Runtime sends one empty report, the row returns to `● Working` or `· Idle`, and the team row's number comes back with it.
4. When you want to step in: select the session row and press Enter to enter the conversation, then type a line. The input releases the pending `wait` at once (`submitInput` → `releaseWait`, execution.ts `:1187`), and the member reads it at its next boundary. What happens to the label then depends on what the member does: a call to another tool clears it (the frame "After you typed one line" below); merely listing tasks through `task_control` does not bring it back; going straight back to `task_control wait` brings it back the moment the wait is requested, and the result recomputes it with the new total. Tier 1 does not take this step for anyone.

Before the threshold (20:15; eval has waited 55 minutes):

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 3
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    1h
    ├─ eng-qa  QA                                 ● Working · 1 task
    │  └─ ● Re-verify the P0 fix once round-5 is l…    Working    1h
    └─ eval    Eval                               ● Working · 1 task
       └─ ● Run v1 acceptance once round-5 is live     Working    1h
```

Across the threshold (20:20, the 12th hop over):

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 2
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    1h
    ├─ eng-qa  QA                                 ● Working · 1 task
    │  └─ ● Re-verify the P0 fix once round-5 is l…    Working    1h
    └─ eval    Eval                          ◔ Waiting 1h00 · 1 task
       └─ ◔ Run v1 acceptance once round-5 is li… Waiting 1h00    1h
```

One hour fifty later (21:10; eng-qa is past the threshold too):

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 1
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    2h
    ├─ eng-qa  QA                            ◔ Waiting 1h10 · 1 task
    │  └─ ◔ Re-verify the P0 fix once round-5 is… Waiting 1h10    2h
    └─ eval    Eval                          ◔ Waiting 1h50 · 1 task
       └─ ◔ Run v1 acceptance once round-5 is li… Waiting 1h50    2h
```

The right panel at the same moment (eval's member row selected; the panel is 33 columns wide):

```
eval
Eval
◔ Waiting 1h50
Task
  Run v1 acceptance once round-5
  is live
  Working
Waiting
  22 timed-out waits
  python3 wait_r3_gate.py
  --bound-min 150
Folder
  /w/eval
Team
  1 conversation
Rind only reports this and does
not step in. Join the
conversation to watch or step
in.
```

With eval's session row selected:

```
Run v1 acceptance once round-5
is live
eval · ResearchDesk
◔ Waiting 1h50 · 2h
Task
  Run v1 acceptance once round-5
  is live
Waiting
  22 timed-out waits
  python3 wait_r3_gate.py
  --bound-min 150
Session
  r-eval
Rind only reports this and does
not step in. Join the
conversation to watch or step
in.
```

After you typed one line (21:12; eval read the input and moved on to another tool):

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 2
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    2h
    ├─ eng-qa  QA                            ◔ Waiting 1h12 · 1 task
    │  └─ ◔ Re-verify the P0 fix once round-5 is… Waiting 1h12    2h
    └─ eval    Eval                               ● Working · 1 task
       └─ ● Run v1 acceptance once round-5 is live     Working    2h
```

After the member handed back (21:25; eval's turn is over):

```
 Agents › ResearchDesk › Organization                    ● 2 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 2
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 1
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    2h
    ├─ eng-qa  QA                            ◔ Waiting 1h25 · 1 task
    │  └─ ◔ Re-verify the P0 fix once round-5 is… Waiting 1h25    2h
    └─ eval    Eval                                    Idle · 1 task
       └─ · Run v1 acceptance once round-5 is live        Idle    2h
```

Left sidebar › Background page (21:10):

```
 Agents › Background                                     ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
 › ● Background           ● 3
 ─ TEAMS · 1 ────────────────
   ● ResearchDesk         ● 1
   + New team
  ·
  ─ RUNNING NOW · 3 ────────────────────────────────────────────────
    ● eng-ops — Task: Watch the upgrade rollout   ResearchDesk ·  2h
    ◔ eng-qa — Task: Re-verify th… Waiting 1h10 · ResearchDesk ·  1h
  › ◔ eval — Task: Run v1 accepta… Waiting 1h50 · ResearchDesk ·  2h
  ─ SERVICES ───────────────────────────────────────────────────────
    ● Agents management                             pid 4310 · up 2h
    ● Shared Runtime                    pid 4318 · up 2h · 3 running
    [ Stop all agents… ]  S
```

Left sidebar › Inbox page (21:10): two members are in a long wait, and Inbox holds nothing.

```
 Agents › Inbox                                          ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
   ● ResearchDesk         ● 1
   + New team
  ·
      Nothing needs you right now
```

Help (press `?`; an excerpt of the Status group in the left column):

```
│ Status
│  !          Needs you
│  ●          Working
│  ◔          Waiting on a task; resumes by itself
│  ↻          Running a job; resumes by itself
│  ⋯          Delegated to its members
│  ◦          Queued
│  ?          Unconfirmed: check it stopped
│  ○          Open on a screen
│  ·          Idle
```

When the main area is under 90 columns (`DETAIL_AT`, agents-view.js `:13`), the right panel moves below the list; the `◔ Waiting 1h50` on the row does not change. A tree narrower than 56 columns already draws `Working` as `●` alone, and draws `Waiting` as `◔` alone.

Side effects (worth knowing; accepted on 2026-12-16, see section 8):

- The top bar's `● 3 Working` does not follow the team row. The top bar counts `memberships.status === "Working"` itself (agents-view.js `:380`); it does not read `teamSummary`, and the status value is still `Working`. So in the frame across the threshold the top bar says `● 3 Working` and the team row says `● 2`: the first answers "how many members are still in a turn", the second "how many members are getting work done".
- `teamSummary` has one more count, `waiting`, and nothing on screen shows it. The only place that lists `working` is the team panel's `Members` line, and that panel cannot be reached in the production interface (`view.entries` comes only from `entriesFor`, which has no team row), so a waiting count there would be visible in tests only; on 2026-12-16 it was decided not to show it. The count is used only to check the team row's `● N`.

Known limits:

- The counters live in memory. A Runtime restart starts them from zero; nothing is written to the task record, and `tasks.jsonl` has no new field.
- `session/replay` does not carry `long_wait_changed`. An observer that joins late sees nothing until the next hop (5 minutes at most).
- The minutes do not tick between hops; they lag by at most one hop.
- A member row shows the longest wait among that member's conversations; a member waiting in several conversations shows only the longest one.
- The "≥60 min" of section 2 is 14 tasks by the scan's measure: the sum of every `wait` call's duration, including the last one that returned the result. The Runtime adds up timed-out waits only (`return_reason === "yield_timeout"`). Rescanned by that measure (section 9), all 14 tasks cross the line: 22.7 hours of timed-out waiting in total, and the other 0.2 hours are the waits that returned because the task had ended. The trigger set is these 14 tasks.

## 7. Verification

Done (2026-12-16, all through real entry points):

1. **Real shared Runtime, end to end** ([long-wait-observe.test.js](../runtime/test/long-wait-observe.test.js)): a real `RuntimeWorker`, a real socket observer, deliveries through `rind/session/deliver`, and no window has any of the sessions open; `RIND_LONG_WAIT_MS=1500`, so real 1 s waits cross the threshold on the second hop.
   - Below the threshold: one timed-out wait, zero reports; the entry in `sessions_changed` never carries `longWait`.
   - Across the threshold: the report shape is `[[2],[3],[]]`, that is reported after the second timed-out wait, refreshed after the third, and cleared by the report that belongs to the end of the turn; the live table carries it while the turn is `running` and shows nothing once the turn is `idle`.
   - The turn moves on to other work: `[[2],[]]`, cleared more than 800 ms before the turn ended.
   - Other work, then `task_control list`: still `[[2],[]]`. The clearance belongs to the other tool call and comes before the request in which the model chose to list; the list's result does not bring the label back.
   - Other work, then a wait again: `[[2],[],[2],[3],[]]`. The third report arrives within 700 ms of the request in which the model chose to wait again (the hop itself is 1000 ms), and the fourth is in step with that wait's result.
   - The model was never told: none of the requests the fixture received contains `long_wait`, `waited_ms`, `timed_out_waits` or `wait_timed_out`.
2. **Supervisor level with real processes** (`shell-and-tasks.test.js`): timed-out waits add up per task in both lanes and are reported only past the threshold; what a `wait` returns and what is saved do not change.
3. **Live table** (`live-sessions.test.js`): the `long_wait_changed` branch and when it clears; `long_wait_changed` was added to the list of the existing test "every event createLiveSessions reacts to is an observer event".
4. **Mutation checks** (three; each turns the real-path test of item 1 red): remove `long_wait_changed` from `OBSERVE_EVENTS`; let every `task_control` result recompute; drop "a requested wait lifts the label".
5. **agent-management**: no logic change, only an optional type field. Of the existing 127 cases, 126 pass; the one that fails (`rind.test.js:273`, "a leader conversation delegates work and the delivery returns as its own turn") was already failing in the baseline before this change and has nothing to do with the live table.
6. **frontend-cli** ([agents-long-wait.test.js](../frontend-cli/test/agents-long-wait.test.js), 10 cases): below the threshold nothing changes, and an empty report or a missing field returns every row to what it was; across it, member rows, session rows and Background rows carry `longWait`, with statuses and order unchanged and no `Waiting` in `STATUS_FILTERS`; the team row's `● N` leaves out a member that is only waiting, and every other field is unchanged item by item; the Inbox list and the whole Inbox page are unchanged; the top bar is unchanged byte for byte; four widths (40 / 52 / 60 / 84 columns) stay in bounds; the detail panel and the legend; in the width a 120-column terminal gives the panel (29 cells), the count has a line of its own and stays whole, and a long command follows it and is cut at its end.
7. **Regression numbers**: runtime 181 of 181 pass; frontend-cli 823 cases, 814 pass, 0 fail, 8 cancelled, 1 skipped (the 8 are the `cancelledByParent` cases in `cli-input-actions` that the baseline already had, and the skipped one is item 9, which does not run by default; the baseline before Tier 1 was 802 pass + 8 cancelled).
8. **The whole chain, all three parts together** ([agents-long-wait-e2e.test.js](../frontend-cli/test/agents-long-wait-e2e.test.js), 2 cases; deep verification, part 1). Items 1 and 6 each test one part. Here the shared Runtime, the management service and the Agents page are real and joined, with no stand-in at any layer: the real `runAgentsPage` on the harness's virtual terminal, the management service the harness starts in a temporary home, a real shared host (`RIND_LONG_WAIT_MS=1500`, so the model's real 1 s waits cross the threshold on the second hop), and a fixture model that really starts a job and really calls blocking `wait` ([fixture-provider.mjs](../runtime/test/helpers/fixture-provider.mjs)). How long was waited and when it is reported are the Runtime's own arithmetic.
   - **The page is open the whole time**: two members with a task each, Watcher in a wait loop and Builder really working. The member row, the conversation row, the panel and the Background page draw `◔ Waiting`; the top bar, the sidebar, the key hints and the Inbox do not; the team row ends in `● 1` (only Builder is working) while the top bar says `● 2 Working`, and after Builder is done they are empty and `● 1 Working`; the label survives a refresh; the count in the panel grows with every hop; when the job ends the label goes and both tasks are `done`; in every snapshot that carried the report, the member's and the conversation's status is still `Working`; none of the requests the model received carries a report field.
   - **The page is opened after the service was started again**: a window opens the member's conversation in the real order of agents-session.js (`attachSession` → `sessionTools` → `session/create` → `bindSession`), gives it a history and closes; a delivery the way `rind send` makes one has the conversation cross the threshold inside a wait; the service stops and starts again while the Runtime is untouched, which is what happens when the daemon is killed or replaced under a long wait. With no page open, the new service already knows the report and that the member is working, earlier than the next report could arrive (one hop is 6 s); the page's first frame that shows the team already carries `◔`.
   - The two take about 15 s and 8 s. Run on their own 13 times in a row (the last 6 with the committed version): all pass, with not one line on stderr.
9. **A slower pace, a longer run** (the third case in the same file, skipped unless `RIND_LONG_WAIT_SOAK=1` is set; deep verification, part 2). Item 8 runs in 15 s by bringing the threshold down to 1.5 s and the hop to 1 s, so the waited time on screen is `0m` from start to finish and the whole thing is a dozen or so hops. This case slows the pace down: 7 s hops, a 90 s threshold (crossed on the thirteenth hop), counted to 120 hops, about 14 minutes, with the screen going from `1m` to `14m`. 120 hops is beyond the P99 of the production tasks in section 2 (48 waits) and nearly five times the 2026-12-15 task (25). The hop is 7 s and not 5 so that minute boundaries fall on a hop sometimes and between hops other times, as they do for real. The page, the service, the Runtime and the model are as real as in item 8, and an observer is attached as well, recording every report the Runtime sends and when it arrived. Five things are checked:
   - **What the Runtime reported**: one report after each hop from the thirteenth on, 13 through 120 in a row, 108 of them, none missing and none twice; each holds this one task and nothing more, so the report never grows; the first came with 90 s or more waited and under 100 s; each hop is counted at between 7 and 10 s; between two reports no more than 3 s passes outside the waits; the last one clears it.
   - **What the screen showed**: all 108 reached the screen, the count going up by one each time in the order the Runtime reported them, with nothing else changing the screen in between; the minutes on the row are the Runtime's `waited_ms` in whole minutes; no `◔` before the first report; every report on screen within 2 s; minute boundaries both on a hop and between hops; when the job ended `◔` was gone and the top bar no longer said `Working`.
   - **What the service passed on**: the counts the service pushed to its subscribers match the Runtime's reports one for one; in every snapshot that carried a report the member's and the conversation's status is `Working`; once it was withdrawn the member is `Idle` and the task `done`.
   - **What the model saw**: 121 waits in all; each of the first 120 showed it the command still running, the 121st showed it that the job had ended with no new output, and after that it reported and stopped; none of the requests the model received carries a report field.
   - **What the processes held on to**: measured after the first report, halfway and at the end. In the process that runs the page and the service, handles 14 → 14 → 14 and active requests 0 → 0 → 0. The Runtime's two processes, the host and its worker, held 117 → 136 → 136 MB resident in the first run and 126 → 143 → 135 MB in the second: up by 16 to 19 MB over the first half, then flat in one run and down in the other, with the two ends under 2 MB apart. That first process's heap after a collection was 10.5 → 13.9 → 19.5 MB, while what the test itself kept at the same moments (every request the model made with all of its history, and every snapshot) was 0.4 → 2.4 → 6.7 MB. The two are of one order, and how much of the heap belongs to the page and the service cannot be told from it, so the heap is recorded and not asserted.
   - Run twice in a row, 847 s each, both pass, with nothing on stderr. A report reached the screen in 3 and 4 ms at the fastest and 102 and 103 ms at the slowest; the slowest turn between two waits took 64 and 101 ms; of 749 s of waiting, 4.5 and 4.1 s in all passed outside the waits.

Deep verification, part 1, found one defect, and it is fixed. In the panel's `Waiting` fact, the count of timed-out waits did not fit at real widths. The panel caps the lines a fact's value may take; the old drawing put the command first and the count last, with a cap of 2. In a 120-column terminal the panel is 29 cells wide and gives a value 27, so any command longer than 27 characters wraps and pushes the count's line out. In this document's own example in section 6, the 40-character `python3 wait_r3_gate.py --bound-min 150` took exactly 2 lines, the count was already gone, and the trailing `…` was what the cut left behind; only the prose never caught up with it. Now the count comes first, on a line of its own (`22 timed-out waits`; five digits still fit), the command follows and is cut at its end when it does not fit, and the cap is 3; both panel examples in section 6 are updated from the real render. The earlier panel test used a 46-cell panel and a short command, which is why it never showed; item 6 now has a case that pins the real width a 120-column terminal gives and a real, long command.

An early version of the same test now and then printed `Cannot change a running session's execution configuration` on stderr. Tracing every write of a session's configuration showed it is not a product defect: the test's "window" opened the conversation with a client that brought no tools, and the management service then checked on it with the member's tools (`reconcile` → `session/replay`), which the Runtime by design refuses while a turn is running. A real window always asks the service for `sessionTools` before it opens a conversation; the two have the same command and arguments, and the Runtime takes the branch that merges them. The test was rewritten in the real order, and the message is gone.

Deep verification, part 2, found one defect in a test fixture, and it is fixed. The fixture ([fixture-provider.mjs](../runtime/test/helpers/fixture-provider.mjs)) said that once the job had ended it makes no further waits, by looking for `return_reason` in the `wait` results the model received. But the model never sees the Runtime's own result; it sees a projection the Runtime hands it (`result-normalizer.ts`): the job's output and, while the job runs, one line, `Command is still running as task …`, and nothing else. So the check never held, and the fixture used up its `LOOP=` count every time. Item 8's two cases did not show it because once the job has ended the remaining waits return at once, which costs too little time for an assertion to notice. The fixture now takes the job as ended once a `wait` came back without that line; in item 9 the model made exactly 121 waits, the first 120 of them with the line. The observation test of item 1 uses the same fixture and still passes.

One existing constraint is recorded as well, for whoever writes such a test next, because debugging stepped on it: `task_control wait` takes no `wait_ms` under 1000 (`shell-tools.ts:1753`), so a test's hop cannot be shorter than that; shorter, and every wait is refused.

Not done:

- **Replaying history** was not done. Rescanned by the Runtime's measure, the trigger set is the 14 tasks of section 2 (see the measure in section 6).
- **A run at the real pace** (a 60-minute threshold, 5-minute hops) was not done. Item 9 is the same thing brought down to 90 s and 7 s, and its hop is not the production 5 minutes; what the Runtime and the service do when one hop really blocks for 5 minutes and a turn runs for an hour or two can only be learned by running at that pace.
- **Rescan after shipping** (deep verification, part 3): P50, P90 and the "≥30 min share" must not move; that is what "did not break it" means. Tier 1 changes nothing the model sees, so this is a safety check, not a proof.

Environment note: the runtime's `http-proxy.test.js` case "routes via HTTP_PROXY and respects NO_PROXY" fails in this machine's shell, because the shell exports a lowercase `no_proxy=127.0.0.1,localhost,::1` and the test only clears uppercase `NO_PROXY`; it passes under `env -u no_proxy`. It is unrelated to this change.

## 8. Settled, and still open

Settled (2026-12-16):

1. The six interface decisions for Tier 1 (section 6).
2. The status value stays `Working` and the projection gains no new status; the row model only carries a `longWait` property, and the renderer decides how to draw it.
3. The clearing rules (5.2): a tool call that is not `task_control`, the turn ending and the task ending all clear it; only a `task_control wait` brings it back, lifted when requested and recomputed when its result arrives; the other `task_control` actions change nothing.
4. `long_wait_changed` is on `OBSERVE_EVENTS`.
5. Where the threshold is set: the `longWaitMs` construction option and `RIND_LONG_WAIT_MS`; production leaves it unset, which is 60 minutes.
6. The team panel's `Members` line shows no waiting count (2026-12-16): that panel cannot be reached in the production interface, so the count would be visible in tests only.
7. The top bar's `● N Working` and the team row's `● N` measure different things (section 6, "Side effects"): accepted as they are (2026-12-16). The first answers "how many members are still in a turn", the second "how many members are getting work done".

Still open:

1. When Tier 1 ships. The code is committed locally in RindTest only; not pushed, not deployed, and production was not restarted.
2. Whether Tier 2's global schema change is acceptable.
3. Whether the budget rule applies after Tier 3's lane switch.

## 9. Reproducing the numbers

Session list: the first 8 characters of the session name are ≥ `20261001`, and `tool_calls.jsonl` holds a line with `name === "bash"`, `args.notify === "manual"` (parse `raw_args` when `args` is missing) and a `model_content` matching `task_[0-9a-f]{32}`.

Per task: the `bash` line gives the task id and the notify (default `on_exit`); for `task_control` lines with `args.action === "wait"` the duration is `ts_end - ts_start`; the final status is the last record for that task in `tasks.jsonl`.

The total waiting time for ≥60 min comes from a follow-up scan (2026-12-16 12:22, UTC+8): the same session list and the same per-task measure, adding up the durations of a task's `wait` calls. In the `manual` lane the 14 tasks waited on ≥60 min total 22.9 hours, of which 8.9 hours are beyond 60 minutes; their final statuses are 10 completed, 2 timed out, 2 failed. The 9 `on_exit` tasks total 16.8 hours; all were started on 2026-12-12 or earlier, and all completed. In the same scan the `manual` tasks waited on ≥30 min are 33 tasks / 35.7 hours / 29.7%, matching section 2.

The numbers by the Runtime's measure come from a rescan on 2026-12-16 14:22 (UTC+8): same session list, same per-task measure, counting only `wait` calls whose `result.data.return_reason` is `"yield_timeout"`. All 14 `manual` tasks waited on ≥60 min cross the line, with 22.7 hours of timed-out waiting in total. The 9 `on_exit` tasks all cross it too, but they all predate `WAIT_TIMEOUT_BUDGET` (introduced on 2026-12-15 in `332f89fe`), under which an `on_exit` task can add up at most 10 minutes of timed-out waiting.

Note that the `wait_ms` cap changed from 60 s to 300 s on 2026-12-15 18:37, so counts before and after are not comparable while durations are. Production is live, so a rescan drifts a little; the heavy-wait counts in the `manual` lane (179 / 33 / 14) matched across three scans on 2026-12-16, and the 14 (22.9 hours) matched again in the 14:22 rescan.
