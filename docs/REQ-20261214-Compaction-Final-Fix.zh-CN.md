# RindTest Compaction Final Hardening Spec (Commit 14, 2026-12-14)

## Objective
Close the 2 P0 and 3 P1 findings independently confirmed in the deep audit of `44074f41..a8be8ff8`, ONLY inside `/dfs/data/research/wesley/RindTest` (follow `AGENTS.md`: never touch `/home/wesley/rind`, never `git push`).

## Required Fixes (5 Focused Items)

### 1. [P0-1] Eliminate Soft Pruning ↔ Usage Anchor ON/OFF Oscillation & Auto-Compact Bypass
- **Location**: `runtime/src/application/context-manager.ts` (`buildMessagesAsync`, `computeTokenPressureStatus`, `resolveUsageAnchor`, `attachContextAnchor`).
- **Requirement**:
  - Prevent the feedback loop where Step N prunes dense old tool output (`~1.9x` density) leaving prose (`~1.0x`), saves a pruned `1.0x` anchor, and Step N+1 extrapolates unpruned `rawLocal` at `1.0x` (or clamped `2.0x` when true density is `2.5x`) and drops below `softThreshold` (55%), flipping pruning OFF→ON→OFF every step and underestimating `auto_compact_active_tokens`.
  - Add pruning-state continuity / hysteresis in the usage anchor (e.g., record `pruning_applied` and `raw_estimated_input_tokens` / pre-pruning calibrated ratio in the anchor for the current `compact_generation`): once pruning has activated in a `compact_generation` and `rawLocal` stays above the activation baseline (or calibrated raw pressure >= softThreshold), keep pruning latched ON instead of turning it off using a residual prose-only anchor, and never underestimate real server tokens on OFF steps.

### 2. [P0-2] Fix `extractPreviousActiveTruth` Header vs Bullet Parsing
- **Location**: `runtime/src/application/context-manager.ts` (`extractPreviousActiveTruth`).
- **Requirement**:
  - Only switch `section` (`"active"` / `"superseded"`) on actual section headers/labels (e.g., `### ACTIVE`, `**ACTIVE**:`, `ACTIVE:...`, `SUPERSEDED / DO NOT USE:...`), NEVER on ordinary bullet sentences starting with `"Active ..."` or `"Superseded ..."` (e.g., `- Superseded the old parser with v2...` inside `### ACTIVE` must remain an `ACTIVE` bullet, never flip `section` to `"superseded"`!).
  - When an `ACTIVE:` or `SUPERSEDED / DO NOT USE:` label line contains inline item content (not boilerplate description like `files currently authoritative on disk...` or `None recorded.`), preserve that inline entry instead of discarding the line with `continue`.

### 3. [P1-1] Fix `forkSession` Compaction Filtering Inside Retained Tail Window
- **Location**: `runtime/src/infrastructure/persistence/session-store.ts` (`forkSession`).
- **Requirement**:
  - Replace `.filter(record => compactionEnd(record) < cut)` with filtering by the set of `compact_id`s referenced by `compact_boundary` messages actually present inside `retained` (`messages.slice(0, cut)`), so forking inside a retained auto-compaction tail window never copies orphan compactions or corrupts `meta.latest_compaction` / `auto_compact_window`.

### 4. [P1-2] Harden `activeTruthLines` (Eviction, Aborted Calls, Bounded Growth)
- **Location**: `runtime/src/application/context-manager.ts` (`activeTruthLines`).
- **Requirement**:
  - Evict any carried-forward `freeformActive` entry whose referenced path matches a path newly mutated/overwritten in the current round (avoid contradictory old + new `ACTIVE` lines for the same file);
  - When `toolRecords` is populated (`records.size > 0`), skip `write_file`/`edit_file` tool calls whose `id` is missing from `toolRecords` (interrupted/unexecuted calls must not be marked `ACTIVE`);
  - Cap `latest` and `overwritten` (e.g., retain the most recent 40 paths each, appending a concise omitted-count note when capped) so multi-round fallback handoffs stay bounded.

### 5. [P1-3] Decouple `includeIds` From Terminal Replay Truncation for `TurnRunner.runCompact`
- **Location**: `runtime/src/infrastructure/persistence/session-store.ts` (`projectToolMessage` / `projectMessages` / `getMessagesSlice`), `runtime/src/application/context-manager.ts`, `runtime/src/core/turn-runner.ts`.
- **Requirement**:
  - Decouple attaching message `.id`s (`includeIds: true`) from terminal truncation (`projectForTerminal`, 4–8 KB cap) via an explicit option (e.g. `toolView?: "model" | "terminal"`), so UI replay callers keep terminal projection while `ContextManager` / `TurnRunner.runCompact` receives both message `.id`s AND full `model_content` (up to 25 KB), ensuring 15 KB `bash` output tails reach the compaction summarizer intact.

## Verification & Delivery
1. Run `npm run build` in `runtime` (0 stale `dist/`).
2. Add real-entrypoint regression tests covering all 5 items (heterogeneous-density 6-step loop with 0 ON/OFF oscillation, `extractPreviousActiveTruth` inversion + inline entries, `forkSession` inside retained tail, `activeTruthLines` eviction/aborted/cap, `TurnRunner.runCompact` preserving tail SHA in a 15 KB `bash` tool result).
3. Run `TMPDIR=/dev/shm/rt env -u no_proxy -u NO_PROXY npm test` in `runtime` — 100% green (including `architecture.test.js` bilingual docs check).
4. Commit cleanly as **Commit 14** on `optimize/session-quality-v0.0.1` (including both `docs/REQ-20261214-Compaction-Final-Fix.{md,zh-CN.md}`), with clean working tree, NO `git push`, NO touching `/home/wesley/rind`.
