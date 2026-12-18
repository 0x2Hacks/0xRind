# RindTest: Clamp out-of-range wait values to the boundary instead of erroring (2026-12-18)

> Status: implemented, not yet live. Code, tests and docs are changed; it takes effect at the next production restart. This is item 1 of section 5 of the joint issue list and the "clamp to the boundary" part of item 17 of the to-do list. The default and the caps are out of scope, see section 4. The two decisions left to the user in the draft were made with the defaults, see section 9.

## 1. Problem

Two "how long to wait" parameters have caps: `yield_time_ms` on `bash` (default 10000, cap 60000) and `wait_ms` on `task_control(action="wait")` (minimum 1000, cap 300000 since the night of 2026-12-15).

When the model writes an integer above the cap, Rind does not run the command and returns an error:

```
{"ok": false, "tool": "bash", "error": "yield_time_ms must be an integer in 0..60000.", "error_type": "InvalidArguments"}
```

The command never starts. The model has to send it again.

## 2. Evidence

Scope: sessions under `/home/wesley/.rind/sessions` whose `tool_calls.jsonl` was last modified no earlier than 2026-12-10 00:00 (UTC+8), parsed line by line, keeping calls whose `ts_start` is no earlier than that moment, with `ok === false` and an `error_message` containing `must be an integer in`. Scanned on 2026-12-18 (UTC+8), read-only.

| Metric | `yield_time_ms` | `wait_ms` |
|---|---|---|
| Failures | 208 | 84 |
| Every bad value was "an integer above the cap" | yes | yes |
| Wrote 120000 | 106 | n/a |
| Retried within 5 steps | 207 | 81 |
| Retry succeeded | 201 | 81 |
| Retry wrote exactly the cap | 170 | 78 |
| Failure to retry | median 4 s, 90% within 18 s, 1.2 h in total | median 3 s, 0.2 h in total |

- In eight and a half days there was no decimal, string or negative value.
- Of the 201 successful `yield_time_ms` retries, 153 got the result inline and 48 went to the background. The commands that went to the background took a median of 110 s; 26 finished within 2 minutes.
- The only extra benefit of the error is that the model gets to choose again. In 31 of the 201 successful retries it chose a smaller value (10000 sixteen times, 0 three times, the rest scattered). In 21 of those the command actually finished within 60 s, so the smaller choice sent it to the background; only the other 10 really waited less. With clamping, those 31 calls wait about 11 minutes more in total.
- Of the 84 `wait_ms` failures, 82 happened while the cap was still 60000; after the cap became 300000 there were 2 (on 12-16).
- By team (first scan, 290 failures across both parameters): Alpha_GROUP 96, Timing3 31, Gold 24, Idea2Test3 23, QiYuan2 20.

## 3. Origin

- The cap has been 60000 since the first version (2026-10-29, `7f3d181e`). Neither the code nor the commit message says why.
- The tool description states the range (`0..60000`); the model does not follow it. None of the prompt files of the six seats that failed most tells it to write 120000.
- It is inconsistent: the legacy forms (`run_in_background`, `bash_output`) silently clamp to the cap and run, see `normalizeBashArguments` (`:1892-1894`) and `bash_output` (`:1846`) in [shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts). The legacy forms were used 0 times since 12-10.

## 4. Constraints: what stays as it is

- **The default 10000 and both caps do not change.** The 1,695 background hand-offs at the 10 s default were checked one by one: in 45% the command ran longer than a minute, so handing off was right, and in 46% to 65% of those the seat used the time for something else. The real cost of one hand-off is one model call plus 5 to 20 s. A 60 s default would block 10.6 h more to get about 1 h back. Raising the cap to 90–300 s loses at every step. The numbers are in section 6 of the joint issue list.
- `timeout_ms`, `notify`, the wait budget (`WAIT_TIMEOUT_BUDGET`), `WaitBudgetExceeded` and the runtime hints do not change.
- No rejection: an integer above the cap is no longer refused.
- None of the six AGENTS.md invariants is involved. Only the argument check of two tools and one note in the result change; the request view, compaction and the persistence split are untouched.

## 5. Design

### 5.1 Rules

1. The value is an integer above the cap: run with the cap. The command starts as usual.
2. Everything else still errors, with the error text unchanged to the byte: decimals, negatives, strings, values below the minimum (1000 for `wait_ms`), wrong types.
3. The result carries one note, in the place where the existing notes are.
4. The tool descriptions say that values above the cap are run with the cap.

### 5.2 What the model sees

After the change, a command that finishes in 40 s (with `exit_code` 0 there is no other note today):

```
(the command's output)

yield_time_ms 120000 is above the 60000 maximum; used 60000 instead.
```

After the change, a command that takes 3 minutes:

```
(the output of the first 60 s)

yield_time_ms 120000 is above the 60000 maximum; used 60000 instead.
Command is still running as task task_937f… Continue it with task_control (action read, task_id …, cursor …), or end your turn and rely on notify=on_exit to deliver completion.
```

The last sentence is the current text and does not change. The note goes before it so that "what to do next" stays the last line.

`task_control(action="wait")` with `wait_ms: 600000` works the same way:

```
(the output)

wait_ms 600000 is above the 300000 maximum; used 300000 instead.
Command is still running as task …
```

It says `used … instead`, not `waited … ms`: the command may finish before the cap is reached, and then the full 60 s were not waited. `instead` is right both when the command finishes and when it is handed off.

The note is appended after the output together with the existing notes by `projectShellForModel` (starts at `:311`; the new block is at `:321-333`) in [result-normalizer.ts](../runtime/src/infrastructure/persistence/result-normalizer.ts). Those notes are added after the output is truncated, so they cannot be cut off.

### 5.3 Where it changes

Line numbers are as of the code after the change on 2026-12-18.

| Where | What changed |
|---|---|
| [shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts) `:315` | New constant `MAX_YIELD_MS = 60000` |
| Same file `:1613` | New function `clampToCap(value, cap)`: clamps only an integer above the cap and returns the clamped value and the original; anything else is returned as it is |
| Same file `:1625` | New function `tagClampedWait`: when a clamp happened and the result is ok, the result `data` gains `<name>_requested` and `<name>_effective`; anything else is returned as it is |
| Same file `:1657` | One more constructor option, `maxYieldMs`, default 60000, no environment variable, lowered only in tests |
| Same file `:1711`, `:1761` | `bash`: `clampToCap` first, then `integer(…, 0, this.maxYieldMs)` as before; `tagClampedWait` after `supervisor.run` returns |
| Same file `:1809`, `:1821` | `task_control`: the same two steps, with `MAX_TASK_WAIT_MS` as the cap |
| Same file `:1914`, `:1957` | Both tool descriptions say that an integer above the cap runs with the cap and the result says so |
| [result-normalizer.ts](../runtime/src/infrastructure/persistence/result-normalizer.ts) `:321-333` | The note goes at the front of the notes list of `projectShellForModel`, only when `data` carries both fields |
| `docs/guide/background`, `docs/internals/04-tools/shell-tools`, `docs/internals/05-autonomy/managed-tasks` (English and zh-CN each) | One sentence each |

The type is checked before clamping so that the error path stays exactly the same: a `Math.min` on a non-number would turn the string `"120000"` into 60000 and let it through.

Unchanged: `maximum` stays in the schema, so providers that validate the schema strictly still stop the value; `integer()` itself, `normalizeBashArguments` and `bash_output` do not change.

The original value goes only into the result of that one call, not into the task record. `tagClampedWait` only changes the one string returned by `supervisor.run` and `control`, after they return; `ProcessRecord` and `tasks.jsonl` are untouched. So the completion notice of the task and any later `read` result do not carry the note, same as today. For a call without a clamp, `tagClampedWait` returns before parsing: the result stays identical to the byte and costs nothing extra.

### 5.4 Relation to the wait budget

A clamped `wait` is an ordinary `wait`: when it times out it counts toward `WAIT_TIMEOUT_BUDGET` as usual, and the third one is refused as usual. No change.

## 6. Tests

Through the real entrypoint as AGENTS.md invariant 6 requires: the real registry, `ShellTools` and `ProcessSupervisor` used by `runtime/test/tools.test.js`, persisted through `ToolCallProcessor` and the real `JsonlSessionStore`. One new test, "an integer above the wait cap runs with the cap and the result says so", covers:

1. Finishes inline: 120000 does not error; status, exit code, stdout and stderr are the same as for the same command with 60000, plus two fields and the note. The call with 60000 does not have the two fields.
2. Handed off: `sleep 4` with `maxYieldMs: 1200` hands off after about 1.2 s (asserted between 1 and 3.5 s), and the note comes before the "still running" sentence. The task then finishes and `wait` returns it.
3. `task_control wait` with 600000: no error, `wait_ms_effective` is 300000, the note is there.
4. Still errors: `-1`, `1.5`, `"120000"` for `yield_time_ms`; `0`, `999`, `1.5`, `"600000"` for `wait_ms`; the error text is identical to before the change.
5. Real persistence: the row in `tool_calls.jsonl` has `ok === true`, both fields in `result` and the note in `model_content`; the `tool` row in `messages.jsonl` still has an empty `content` (invariant 1).
6. In the existing "contracts" test, `300001` and `60001` move from "must error" to "pass validation and reach the task lookup". The rule they used to guard was "above the cap errors", which is exactly the behaviour being changed.

Three things are not tested directly and were confirmed by reading the code:

- "Blocks no longer than 300000" did not wait the full 5 minutes. The value passed to `supervisor.control` is the clamped 300000, and `wait_ms_effective` asserts that value.
- "A timed-out wait counts toward the budget" is not tested. The clamp happens before `supervisor.control` is called, the budget is counted inside `control` (`record.wait_timeouts`), and what it sees is no different from an ordinary `wait_ms: 300000`. Testing it would take several 5-minute waits in a row.
- "Notifies as usual" is not tested. The handed-off call used the default `notify`; the test only checks that the task finishes and `wait` returns it, not the notice.

Mutation check: with the clamp switched off in the build output, both the existing "contracts" test and the new test turn red; a rebuild restores them.

Of the 5 test files that mention `yield_time_ms`, only `runtime/test/tools.test.js` was changed for this change (items 1 to 6 above). The other 4 are unchanged: `runtime/test/server-protocol.test.js`, `runtime/test/helpers/fixture-provider.mjs`, `frontend-cli/test/bash-task-e2e.test.js`, `frontend-cli/test/shared-runtime.test.js`.

## 7. Rollout

- Takes effect at the next production restart. I do not restart.
- No data migration, no switch. Rolling back is reverting the commit.
- After the rollout, scan again with the scope of section 2: failures with `must be an integer in` should only be non-integers (expected 0); the number of results carrying the note should be about the share that used to error.

## 8. Risks

1. The model will not drop the habit of writing big numbers because of the clamp. Harmless, but the note must be there, or it believes 2 minutes have passed. A background hand-off result carries `elapsed_ms` and `started_at` to check.
2. In about 15% of the cases (those 31) the model loses the chance to choose again, at a cost of about 11 minutes per 8 days, fleet-wide.
3. The gain is certain but small: 292 fewer round trips and about 1.4 h per eight and a half days.

## 9. The two decisions left to the user in the draft

The user said to go ahead, so both were made with the defaults; change them any time:

1. The wording of the note. English, like the existing notes. The draft said `waited 60000 ms`; the implementation says `used 60000 instead`, for the reason in 5.2.
2. The cap injection point for tests. Added, named `maxYieldMs`: an option of the `ShellTools` constructor, default 60000, no environment variable.
