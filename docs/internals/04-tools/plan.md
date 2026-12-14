# Plan: Persist Step State, Preserve Progress During Compaction

English | [简体中文](plan.zh-CN.md)

The plan is the current session's control state. update_plan submits a complete list every time, avoiding hard-to-track partial changes when individual steps are added or removed.

~~~mermaid
flowchart LR
    M["update_plan: complete ordered list"] --> V["normalize_plan"]
    V --> F[("session plan.json")]
    F --> S["build_plan_snapshot"]
    S --> H["compaction handoff attaches the plan snapshot"]
    M --> E["plan_updated / tool_result"]
    E --> UI["Surface plan view"]
~~~

Each item contains step and status; the statuses are pending, in_progress, completed, and cancelled (prompt guidance recommends keeping a single active step in_progress, while runtime validation accepts multiple in_progress steps for parallel progress). Array order is the display and execution priority; an empty list clears the plan. File writes use a temporary file in the same directory and a replacement, and require the session to already be persisted.

During compaction, CompactionService reads a bounded summary of the current plan.json and attaches it to the handoff, so the model does not depend solely on an update_plan call from much earlier in the conversation. A plan describes "what still needs to be done" and should not carry factual research notes.

The plan_updated event is emitted as soon as TurnRunner parses the model's call; by itself it cannot prove that the plan.json write succeeded, and in the end it is the tool_result that counts. This distinction also applies to the UI: declaring that an update is about to happen and having committed an update are different stages.

## Current-Turn Contract and Close-Out Feedback

update_plan is strictly for steps that can be executed directly in the current turn or its execution chain. Cross-date schedules, future watchdogs or reminders, and items that wait on the user or on an external reply do not belong in plan; they go into prose reports or an on-disk ledger. Before the final delivery, every step should be completed or cancelled, or the plan cleared with an empty list.

The tool result carries a close-out status instead of a bare acknowledgement: `Plan cleared — ready to deliver.` for an empty list, `Plan updated (3/3 completed — ready to deliver).` when every step is terminal, and `Plan updated (2/4 completed; remaining: 1 in_progress, 1 pending). Finish executable steps or cancel/clear deferred, cross-date, or user-waiting items before final delivery.` while steps remain. The model therefore sees the unfinished count before drafting its final response.

Plan-Guard is the backstop, not the primary channel. At the end of a sampling round without tool calls, TurnRunner reminds the model at most once per turn, and only when an update_plan call actually completed in that same turn and plan.json still holds pending or in_progress steps. A call the model issued but that was rejected (invalid plan, truncated argument JSON) does not count, so a plan.json left over from an earlier turn never fires the guard; pending calls executed by a resumed turn follow the same rule. Delegated work, a pending ask_user_question, any non-complete goal, a running on_exit task, and missing or corrupt plan files all pass through without a reminder.

## One Plan Has Only One Current Value

~~~json
{"plan":[{"step":"Locate the failure","status":"completed"},{"step":"Fix and run the regression","status":"in_progress"}]}
~~~

This is the shape of update_plan's arguments, not the complete on-disk format of plan.json; the on-disk file also carries schema_version. The next submission must provide a complete new list; an old step that is not in the list is not part of the current plan. The schema and status validation performed at write time prevents the UI and the model from each guessing their own plan structure.

A corrupted plan file must not be treated by default as "all tasks are done". Read errors must be reported clearly, and attaching the plan during compaction uses best-effort reading; even when the plan is absent, the original tool and message facts remain available for tracing, but a new handoff must not fabricate progress.

Code entry points: [plan tools](../../../runtime/src/infrastructure/tools/control-tools.ts), [plan storage](../../../runtime/src/infrastructure/persistence/session-store.ts), [plan specification](../../../runtime/src/domain/models.ts). Verification: [plan tools](../../../runtime/test/tools.test.js), [plan guard and close-out feedback](../../../runtime/test/plan-guard.test.js), [session isolation](../../../runtime/test/persistence.test.js), [compaction summary](../../../runtime/test/context-and-turn.test.js).

[Back to the series map](../README.md)
