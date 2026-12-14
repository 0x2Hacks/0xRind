# RindTest Engineering Guardrails

## Hard Boundaries
- Work ONLY inside `/dfs/data/research/wesley/RindTest`. NEVER modify `/home/wesley/rind`, NEVER restart production daemons, and NEVER run `git push`.
- Keep bilingual docs paired (`docs/<name>.md` + `docs/<name>.zh-CN.md`) so `architecture.test.js` stays green.
- Always rebuild (`npm run build`) after TypeScript edits and verify 0 stale `dist/` files before committing.

## Rind Architecture Invariants (Do Not Violate)
1. **Split Persistence**: `messages.jsonl` stores `role: "tool"` rows with empty `content: ""`; actual tool output (`model_content`, `attachments`, `ok`) lives in `tool_calls.jsonl` (`toolRecords`). Any sizing/audit over raw messages MUST hydrate from `toolRecords` on copied rows without mutating originals.
2. **View vs Internal Separation**: Outbound request-view transforms (pruning, intent anchor) apply ONLY to `modelMessages`. Compaction summarizers (`TurnRunner.runCompact`) and snapshots MUST receive unpruned `internal_messages` (or stay self-consistent with `estimated_total`).
3. **Synthetic User Messages**: `<runtime_notification>`, `plan_guard`, `skill_snapshot`, and `team_delivery` carry `role: "user"`. Turn-counting, pruning protection, and tail-window boundaries MUST distinguish real user turns from synthetic messages.
4. **Usage Anchor Calibration**: Any token-saving request transform MUST remain compatible with `resolveUsageAnchor` (never silently drop server-side token calibration ratio and bypass auto-compact).
5. **Compaction Multi-Round Continuity**: Compaction #N+1 MUST include uncompacted tail messages retained by Compaction #N (never skip them via `boundaryIndex + 1`) and preserve/update `Active Truth & Superseded Artifacts` across ≥3 consecutive compactions.
6. **Test Discipline**: Never delete an old helper without verifying every implicit invariant it enforced. Every new feature/fix MUST be tested through its real public entrypoint (e.g., `TurnRunner.runCompact`, `compactAsync`, real `JsonlSessionStore` persistence), not only synthetic unit inputs.
