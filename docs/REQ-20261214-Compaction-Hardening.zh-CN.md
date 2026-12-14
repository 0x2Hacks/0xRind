# RindTest Compaction Hardening Spec (Commit 13, 2026-12-14)

## Objective
Fix all 4 P0, 3 P1, and key P2 defects uncovered during the independent dual-blind adversarial audit of Commits 11–12 (`f92016d6`), ONLY inside `/dfs/data/research/wesley/RindTest` (never touch `/home/wesley/rind`, never `git push`).

## Required Fixes

### P0 (All 4 Mandatory)
1. **P0-1 (`TurnRunner.runCompact` summarizer input)**: Pass unpruned `compactionContext.internal_messages` (not pruned `compactionContext.messages`) to `compactionService.compactAsync` so historical tool-output tails (SHAs, errors, verdicts) are never destroyed before summarization.
2. **P0-2 (Pruning vs Usage Anchor calibration)**:
   - Trigger `pruneToolOutputsForRequest` using the server-calibrated active token estimate (when a valid anchor exists), not raw local estimate alone;
   - When pruning shrinks `effectiveEstimate` below a prior pre-pruning `usageAnchor.localEstimate`, preserve the server calibration ratio (or scale proportionally by `prunedLocal / rawLocal`) instead of falling back to uncalibrated local tokens (`current_estimate_below_anchor`) and silently bypassing auto-compact at 93%+ real usage.
3. **P0-3 (2nd+ compaction `sourceStart` skipping prior retained tail)**:
   - When Compaction #1 retains a tail window (`cut_1 < boundaryIndex`), Compaction #2 MUST start from the uncompacted tail (`previous.source.message_end_index_exclusive`, excluding the boundary marker itself) rather than `boundaryIndex + 1`, so retained turns are neither skipped in tail-window sizing nor permanently lost in fallback handoffs.
4. **P0-4 (Synthetic `user` messages piercing `protectedTurns` / `retentionTurns`)**:
   - Exclude synthetic `user` messages (`<runtime_notification>`, `plan_guard`, `skill_snapshot`, `team_delivery`, compact continuation) from real-user turn counting in both `pruneToolOutputsForRequest` and `retentionTurns`, ensuring mid-turn notifications/skills never prune the active turn or split a real user prompt from its context.

### P1 (All 3 Mandatory)
5. **P1-1 (KV-cache prefix stability under pruning)**:
   - Avoid shifting `pruneBefore` on every single new turn (which busts 50–62% of the KV cache prefix every turn). Use a quantized / ratcheted watermark (e.g., advance `pruneBefore` in multi-turn steps or only when crossing a threshold/epoch) so the pruned prefix remains byte-identical across consecutive turns until a step boundary is reached.
6. **P1-2 (`Active Truth & Superseded Artifacts` multi-compaction continuity & accuracy)**:
   - Ignore failed tool calls (`records.get(id)?.ok === false`) in `activeTruthLines`;
   - Scan both projected `message.tool_calls` and raw `message.meta.tool_calls` (normalize `./foo` vs `foo`);
   - Carry forward / merge prior handoff's `Active Truth & Superseded Artifacts` across ≥3 consecutive fallback compactions (prevent `excerpt(2000)` from truncating it away);
   - Update `buildCompactPrompt` (`prompts.ts`) to explicitly instruct carrying forward and updating still-valid `ACTIVE` and `SUPERSEDED / DO NOT USE` entries from the previous handoff;
   - Fix `latestPinnedUserRequests` regex to match the latest (outermost/newest) `User's original requests` section instead of an older nested `Previous compact handoff:` copy.
7. **P1-3 (Tail-window sizing & boundary integrity)**:
   - Include tool image attachments in `turnTokens` / `imageBudgetExceeded` checks (including the latest turn);
   - Account for `missingToolMessages` (persisted `toolRecords` without a `role: "tool"` row yet) during tail sizing;
   - Match `recentStart` in `compactAsync` from the tail/suffix (or message IDs rather than first occurrence of a duplicate `tool_call_id`);
   - Ensure `buildCompaction` fallback excludes retained tail messages from `lastAssistant`, `toolIds`, and `history_digest`, and never persists an invalid boundary.

### P2 (Cleanliness & Robustness)
8. **P2-1**: Keep `/context` breakdown (`buildContextSnapshot`) consistent with post-pruning `estimated_total` (or clearly reflect pruned tool tokens).
9. **P2-2**: Fix `pruneToolOutputsForRequest` net `charsSaved` (skip folding if placeholder >= original), UTF-16 surrogate-safe preview slicing, `NaN`/`protectedTurns: 0` guards, and preserve JSON error signal (`ok: false`) so `AnthropicMessagesClient` does not flip `is_error` from `true` to `false`.
10. **P2-3**: Emit `- None recorded.` under `SUPERSEDED / DO NOT USE` when only `edit_file` mutations exist.

## Verification & Delivery
1. Include `AGENTS.md` and this doc pair in Commit 13 (or commit cleanly on `optimize/session-quality-v0.0.1` in `RindTest`).
2. Run `npm run build` in `runtime` (0 stale `dist/`).
3. Add real-entrypoint regression tests covering every P0, P1, and P2 fix (including `TurnRunner.runCompact`, 2x/3x consecutive compactions, usage-anchor + pruning, synthetic user messages, failed `write_file`, surrogate pairs, Anthropic `is_error`).
4. Run `TMPDIR=/dev/shm/rt env -u no_proxy -u NO_PROXY npm test` in `runtime` — 100% green.
5. Report exact commit hash, changed files, and test summary for independent re-verification.
