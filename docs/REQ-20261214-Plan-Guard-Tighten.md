# RindTest Plan & Plan-Guard Refinement Spec (Commit 15, 2026-12-14)

## Objective
Eliminate post-delivery "zombie" Plan-Guard reminders by tightening `update_plan` into a strict current-turn executable task contract with inline close-out feedback, and constraining `Plan-Guard` to a single current-turn-only safety check. Work ONLY inside `/dfs/data/research/wesley/RindTest` (follow `AGENTS.md`: never touch `/home/wesley/rind`, never `git push`).

## Required Changes

### 1. Tighten `update_plan` Contract & Add Inline Close-Out Feedback (`runtime/src/infrastructure/tools/control-tools.ts`)
- **Tool description (`createPlanToolSpec`)**:
  - Explicitly state that `update_plan` is **strictly for directly executable steps in the current turn/execution chain**.
  - Explicitly forbid putting **cross-date schedules, future watchdogs/reminders, or waiting-on-user / waiting-on-external-reply items** into `plan` (those belong in prose reports or on-disk ledgers, not `plan`).
  - State that before final delivery, all executable steps should be marked `completed`/`cancelled` (or cleared with `[]`).
- **Return message (`updatePlan`)**:
  - Keep `plan.json` format and schema 100% backward-compatible.
  - Return concise close-out status feedback directly in `toolOk("update_plan", ...)` so the model sees unfinished items *before* writing its final response:
    - Empty plan (`[]`): `"Plan cleared — ready to deliver."`
    - All steps terminal (`completed`/`cancelled`): concise summary ending with `"ready to deliver."` (e.g. `"Plan updated (3/3 completed — ready to deliver)."`).
    - Unfinished steps remain (`in_progress`/`pending`): concise count + reminder (e.g. `"Plan updated (2/4 completed; remaining: 1 in_progress, 1 pending). Finish executable steps or cancel/clear deferred, cross-date, or user-waiting items before final delivery."`).

### 2. Constrain `Plan-Guard` to Current-Turn-Only, Max 1 Check (`runtime/src/core/turn-runner.ts`)
- **No cross-turn zombies**: Only trigger `Plan-Guard` when `turnToolNames.has("update_plan")` is `true` (the plan was actually created/updated in the current turn). Never fire on stale `plan.json` left over from earlier turns!
- **Max 1 reminder per turn**: Lower the per-turn cap from `2` to `1` (`firedCount >= 1` -> pass through).
- **Keep existing pass-through rails**: `ask_user_question`, `delegate`, active `/goal`, pending `on_exit` tasks, and missing/corrupt/all-terminal plans continue to pass through untouched.
- **Anti-spam reminder wording**: Clearly state that if remaining steps are already done, or are cross-date / external-waiting / user-decision items, simply call `update_plan` to mark them `completed`/`cancelled` (or clear `[]`) and finish with a brief acknowledgement — **do NOT repeat already-delivered reports or run pointless shell commands (e.g. `date`)**.
- Remove any now-unused cross-turn staleness code cleanly if superseded by the `turnToolNames.has("update_plan")` gate.

## Verification & Delivery
1. Update/add tests (e.g. `runtime/test/plan-guard.test.js` and any `control-tools` test asserting exact `"Plan updated"` text) covering:
   - `update_plan` description & return messages (empty, all-terminal, remaining);
   - `Plan-Guard` fires at most **1** time when `update_plan` was called in the current turn with unfinished steps;
   - `Plan-Guard` does **NOT** fire on stale `plan.json` from a prior turn when `update_plan` was not called in the current turn;
   - Existing pass-through rails (`ask_user_question`, `delegate`, `/goal`, `on_exit` tasks) all stay green.
2. Run `npm run build` in `runtime` (0 stale `dist/`).
3. Run `TMPDIR=/dev/shm/rt env -u no_proxy -u NO_PROXY npm test` in `runtime` — 100% green (including `architecture.test.js` bilingual docs check).
4. Commit cleanly as **Commit 15** on `optimize/session-quality-v0.0.1` (including both `docs/REQ-20261214-Plan-Guard-Tighten.{md,zh-CN.md}`), with clean working tree, NO `git push`, NO touching `/home/wesley/rind`.
