import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { CancellationToken } from "../domain/cancellation.js";
import { CancelledError, PersistenceError, ProviderError } from "../domain/errors.js";
import {
  COMPACT_BOUNDARY_KIND,
  COMPACT_CONTINUATION_USER_CONTENT,
  COMPACT_HANDOFF_REASONING_CONTENT,
  TERMINAL_STATES,
  extractToolCallIds,
  isCompactBoundaryMessage,
  validateCompactHandoffBoundary,
  type ChatClient,
  type ModelCompletion,
} from "../domain/models.js";
import { imageBudgetExceeded } from "../infrastructure/images.js";
import {
  CONTEXT_RECORD_KINDS,
  MISSING_TOOL_RESULT_CONTENT,
  projectMessages,
  type JsonlSessionStore,
} from "../infrastructure/persistence/session-store.js";
import type { TaskJournal } from "../infrastructure/persistence/task-journal.js";
import { renderAvailableSkills } from "../infrastructure/skills.js";
import { buildCompactPrompt } from "../prompts.js";

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 256000;
export const DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT = 75;

export function positiveInt(value: unknown, defaultValue: number): number;
export function positiveInt(value: unknown, defaultValue?: null): number | null;
export function positiveInt(value: unknown, defaultValue: number | null = null): number | null {
  if (typeof value === "boolean") return defaultValue;
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return parsed;
}

function nonNegativeInt(value: unknown): number {
  if (typeof value === "boolean") return 0;
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

export function positiveFiniteNumber(value: unknown): number | null {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function readIntField(obj: Record<string, unknown>, ...names: string[]): number {
  for (const name of names) {
    const raw = obj[name];
    if (raw === undefined || raw === null || typeof raw === "boolean") continue;
    const parsed = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function readNestedIntField(
  obj: Record<string, unknown>,
  parentName: string,
  childName: string,
): number {
  const parent = obj[parentName];
  if (parent && typeof parent === "object" && !Array.isArray(parent)) {
    return readIntField(parent as Record<string, unknown>, childName);
  }
  return readIntField(obj, childName);
}

export function extractUsageDict(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== "object") return null;
  const root = value as Record<string, unknown>;
  const rawUsage = root.usage !== undefined && root.usage !== null ? root.usage : value;
  if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return null;
  const usage = rawUsage as Record<string, unknown>;
  const inputTokens = readIntField(usage, "prompt_tokens", "input_tokens");
  const cachedInputTokens =
    readNestedIntField(usage, "prompt_tokens_details", "cached_tokens") ||
    readIntField(usage, "cached_input_tokens", "cached_tokens");
  const outputTokens = readIntField(usage, "completion_tokens", "output_tokens");
  const reasoningOutputTokens =
    readNestedIntField(usage, "completion_tokens_details", "reasoning_tokens") ||
    readIntField(usage, "reasoning_output_tokens", "reasoning_tokens");
  const totalTokens = readIntField(usage, "total_tokens") || inputTokens + outputTokens;
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningOutputTokens,
    total_tokens: totalTokens,
  };
}

export function normalizeSamplingUsage(
  usage: unknown,
  options: { samplingKind: string; contextWindowTokens: number },
): Record<string, unknown> | null {
  const extracted = extractUsageDict(usage);
  if (!extracted) return null;
  const inputTokens = Math.max(0, Math.trunc(extracted.input_tokens || 0));
  const cachedTokens = Math.max(0, Math.trunc(extracted.cached_input_tokens || 0));
  const contextWindow = Math.max(1, Math.trunc(options.contextWindowTokens || 1));
  const cacheHitRate = inputTokens > 0 ? cachedTokens / inputTokens : 0.0;
  const contextUsagePercent = inputTokens / contextWindow;
  return {
    sampling_kind: options.samplingKind,
    input_tokens: inputTokens,
    cached_input_tokens: cachedTokens,
    cache_hit_rate: cacheHitRate,
    output_tokens: Math.max(0, Math.trunc(extracted.output_tokens || 0)),
    reasoning_output_tokens: Math.max(0, Math.trunc(extracted.reasoning_output_tokens || 0)),
    total_tokens: Math.max(0, Math.trunc(extracted.total_tokens || 0)),
    context_window_tokens: contextWindow,
    context_usage_percent: contextUsagePercent,
  };
}

export const USAGE_RECORD_FIELDS = [
  "sampling_kind",
  "input_tokens",
  "cached_input_tokens",
  "cache_hit_rate",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
  "context_window_tokens",
  "context_usage_percent",
] as const;

function localIsoTimestamp(): string {
  const now = new Date();
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");
  const localMs = now.getTime() - now.getTimezoneOffset() * 60_000;
  const localIso = new Date(localMs).toISOString().slice(0, -1);
  return `${localIso}${sign}${hh}:${mm}`;
}

export function buildUsageRecord(
  usage: Record<string, unknown>,
  options?: { sessionId?: string; model?: string; ts?: string | null },
): Record<string, unknown> {
  const source = usage && typeof usage === "object" ? usage : {};
  const record: Record<string, unknown> = {};
  for (const field of USAGE_RECORD_FIELDS) {
    if (field in source) {
      record[field] = source[field];
    }
  }
  record.ts = options?.ts || localIsoTimestamp();
  record.session_id = String(options?.sessionId || "");
  record.model = String(options?.model || "");
  return record;
}

const ANCHOR_RATIO_MIN = 0.2;
const ANCHOR_RATIO_MAX = 2.0;
const PRE_PRUNING_RATIO_MAX = 4.0;

function anchorRatio(
  serverInputTokens: number,
  localEstimatedInputTokens: number,
  maxRatio: number = ANCHOR_RATIO_MAX,
): number {
  const ratio = serverInputTokens / localEstimatedInputTokens;
  return Math.max(ANCHOR_RATIO_MIN, Math.min(maxRatio, ratio));
}

export function attachContextAnchor(
  usage: Record<string, unknown>,
  options: {
    contextStats: Record<string, unknown>;
    model?: string | null;
    compactGeneration?: number | null;
    pruning?: {
      applied: boolean;
      rawEstimatedInputTokens: number | null;
      activationRawEstimatedInputTokens?: number | null;
      rawCalibratedInputTokens?: number | null;
      prePruningRatio?: number | null;
      latched?: boolean;
    } | null;
  },
): Record<string, unknown> {
  const anchored: Record<string, unknown> = { ...(usage || {}) };
  const localTokens = positiveInt(options.contextStats?.estimated_input_tokens);
  const generation = positiveInt(options.compactGeneration);
  if (localTokens === null || generation === null) {
    return anchored;
  }
  const anchor: Record<string, unknown> = {
    local_estimated_input_tokens: localTokens,
    local_estimated_chars: nonNegativeInt(options.contextStats?.estimated_chars),
    context_message_count: nonNegativeInt(options.contextStats?.message_count),
    compact_generation: generation,
    created_at: new Date().toISOString(),
  };

  // Pruning-state continuity (P0-1): carry forward unpruned raw baseline and
  // calibrated raw pressure whenever the outbound request was pruned so the
  // next step never extrapolates unpruned dense history at a prose-only ratio.
  const statsPruning =
    options.contextStats?.tool_output_pruning &&
    typeof options.contextStats.tool_output_pruning === "object" &&
    !Array.isArray(options.contextStats.tool_output_pruning)
      ? (options.contextStats.tool_output_pruning as Record<string, unknown>)
      : null;
  const pruningApplied = options.pruning
    ? Boolean(options.pruning.applied)
    : statsPruning?.applied === true;
  if (pruningApplied) {
    anchor.pruning_applied = true;
    const rawTokens =
      positiveInt(options.pruning?.rawEstimatedInputTokens) ??
      positiveInt(statsPruning?.raw_estimated_input_tokens);
    const effectiveRawTokens = rawTokens !== null ? Math.max(rawTokens, localTokens) : null;
    if (effectiveRawTokens !== null) {
      anchor.raw_estimated_input_tokens = effectiveRawTokens;
    }
    const activationRaw =
      positiveInt(options.pruning?.activationRawEstimatedInputTokens) ??
      positiveInt(statsPruning?.activation_raw_estimated_input_tokens) ??
      effectiveRawTokens;
    if (activationRaw !== null) {
      anchor.pruning_activation_raw_tokens = activationRaw;
    }

    const serverInputTokens = positiveInt(usage?.input_tokens);
    const predictedPruned = positiveInt(options.contextStats?.auto_compact_active_tokens);
    const rawCalibratedBefore =
      positiveInt(options.pruning?.rawCalibratedInputTokens) ??
      positiveInt(statsPruning?.raw_calibrated_input_tokens) ??
      effectiveRawTokens;
    const rawFromAnchor =
      statsPruning?.raw_calibrated_from_anchor === true ||
      (statsPruning?.raw_calibrated_from_anchor !== false &&
        positiveInt(options.pruning?.rawCalibratedInputTokens) !== null);

    let rawCalibrated = rawCalibratedBefore;
    if (rawCalibrated !== null && serverInputTokens !== null) {
      // Fold any positive density surprise revealed by the server on the pruned
      // outbound request (e.g. a dense new recent turn) into the unpruned estimate,
      // without letting a lower prose-only residual erase pre-pruning dense history.
      if (predictedPruned !== null && serverInputTokens > predictedPruned) {
        rawCalibrated += serverInputTokens - predictedPruned;
      }
      if (!rawFromAnchor && effectiveRawTokens !== null && localTokens > 0) {
        const serverRatio = serverInputTokens / localTokens;
        if (Number.isFinite(serverRatio) && serverRatio > 1) {
          const cappedRatio = Math.min(PRE_PRUNING_RATIO_MAX, serverRatio);
          rawCalibrated = Math.max(rawCalibrated, Math.round(effectiveRawTokens * cappedRatio));
        }
      }
      rawCalibrated = Math.max(rawCalibrated, serverInputTokens);
    }
    if (rawCalibrated !== null) {
      anchor.raw_calibrated_input_tokens = rawCalibrated;
    }

    let prePruningRatio =
      positiveFiniteNumber(options.pruning?.prePruningRatio) ??
      positiveFiniteNumber(statsPruning?.pre_pruning_ratio);
    if (prePruningRatio === null && rawCalibrated !== null && effectiveRawTokens !== null && effectiveRawTokens > 0) {
      prePruningRatio = rawCalibrated / effectiveRawTokens;
    }
    if (prePruningRatio !== null) {
      anchor.pre_pruning_ratio = Number(prePruningRatio.toFixed(6));
    }
  }

  if (typeof options.model === "string" && options.model.trim()) {
    anchor.model = options.model.trim();
  }
  anchored.anchor = anchor;
  return anchored;
}

export class ContextBudget {
  hard_limit_tokens: number | null;
  system_budget_tokens: number;
  conversation_budget_tokens: number;
  tool_budget_tokens: number;
  context_window_tokens: number | null;
  auto_compact_token_limit_percent: number;
  auto_compact_enabled: boolean;

  constructor(options?: {
    hardLimitTokens?: number | null;
    systemBudgetTokens?: number;
    conversationBudgetTokens?: number;
    toolBudgetTokens?: number;
    contextWindowTokens?: number | null;
    autoCompactTokenLimitPercent?: number;
    autoCompactEnabled?: boolean;
  }) {
    this.hard_limit_tokens = options?.hardLimitTokens ?? null;
    this.system_budget_tokens = options?.systemBudgetTokens ?? 2000;
    this.conversation_budget_tokens = options?.conversationBudgetTokens ?? 6000;
    this.tool_budget_tokens = options?.toolBudgetTokens ?? 20000;
    this.context_window_tokens =
      options?.contextWindowTokens !== undefined
        ? options.contextWindowTokens
        : DEFAULT_CONTEXT_WINDOW_TOKENS;
    this.auto_compact_token_limit_percent =
      options?.autoCompactTokenLimitPercent ?? DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT;
    this.auto_compact_enabled = options?.autoCompactEnabled ?? true;
  }

  static default(): ContextBudget {
    return new ContextBudget();
  }

  resolvedContextWindowTokens(): number {
    return positiveInt(this.context_window_tokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
  }

  resolvedAutoCompactTokenLimitPercent(): number {
    const percent = positiveInt(
      this.auto_compact_token_limit_percent,
      DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT,
    );
    return Math.min(100, percent);
  }

  resolvedAutoCompactTokenLimit(): number {
    return Math.max(
      1,
      Math.floor(
        (this.resolvedContextWindowTokens() * this.resolvedAutoCompactTokenLimitPercent()) / 100,
      ),
    );
  }

  resolvedHardLimitTokens(): number {
    return positiveInt(this.hard_limit_tokens, this.resolvedContextWindowTokens());
  }

  toDict(): Record<string, unknown> {
    return {
      hard_limit_tokens: this.resolvedHardLimitTokens(),
      system_budget_tokens: this.system_budget_tokens,
      conversation_budget_tokens: this.conversation_budget_tokens,
      tool_budget_tokens: this.tool_budget_tokens,
      context_window_tokens: this.resolvedContextWindowTokens(),
      auto_compact_token_limit_percent: this.resolvedAutoCompactTokenLimitPercent(),
      auto_compact_enabled: this.auto_compact_enabled,
      auto_compact_token_limit: this.resolvedAutoCompactTokenLimit(),
    };
  }
}

export interface ContextEstimate {
  readonly message_count: number;
  readonly estimated_input_tokens: number;
  readonly estimated_chars: number;
  readonly system_tokens: number;
  readonly conversation_tokens: number;
  readonly tool_tokens: number;
  readonly tool_schema_tokens: number;
  readonly over_hard_limit: boolean;
}

const CJK_PATTERN =
  /[\u4e00-\u9fff\u3400-\u4dbf\u{20000}-\u{2a6df}\u{2a700}-\u{2ebef}\u{30000}-\u{323af}]/u;

function stripInternalMessageFields(message: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(message)) {
    if (!k.startsWith("_")) out[k] = v;
  }
  return out;
}

/** Distinguish real user turns from synthetic user-role machine injections
 * (`<runtime_notification>`, `plan_guard`, `skill_snapshot`, `team_delivery`,
 * `goal_checkpoint`, and compact continuation messages) across both raw
 * (`meta`) and projected (`_rind_meta` / stripped) message views. */
export function isRealUserMessage(message: Record<string, unknown> | null | undefined): boolean {
  if (!message || typeof message !== "object" || message.role !== "user") return false;
  const meta = (message._rind_meta || message.meta) as Record<string, unknown> | undefined;
  const kind =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? String(meta.kind || "")
      : "";
  if (kind && CONTEXT_RECORD_KINDS.has(kind)) return false;
  const content = typeof message.content === "string" ? message.content : "";
  const trimmed = content.trim();
  if (!trimmed) {
    return Array.isArray(message.attachments) && message.attachments.length > 0;
  }
  if (content === COMPACT_CONTINUATION_USER_CONTENT || trimmed === COMPACT_CONTINUATION_USER_CONTENT) {
    return false;
  }
  if (
    trimmed.startsWith("<runtime_notification") ||
    trimmed.startsWith('{"runtime_notification":') ||
    trimmed.startsWith("<skill_content") ||
    trimmed.startsWith("<user_intent_anchor") ||
    trimmed.startsWith("Delegated work settled:")
  ) {
    return false;
  }
  if (trimmed.startsWith("Continue the active goal below.") && trimmed.includes("<goal_objective>")) {
    return false;
  }
  return true;
}

/** UTF-16 surrogate-safe prefix slice so previews never end on a lone high surrogate. */
function safeUtf16Prefix(text: string, maxUnits: number): string {
  const limit = Math.max(0, Math.trunc(maxUnits));
  if (limit === 0 || text.length === 0) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    const nextCode = end < text.length ? text.charCodeAt(end) : 0;
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function parseToolErrorMeta(
  message: Record<string, unknown>,
  content: string,
): { isError: boolean; errorType: string | null } {
  if (message.is_error === true) {
    return { isError: true, errorType: null };
  }
  const trimmed = content.trimStart();
  if (trimmed.startsWith("{") && trimmed.includes('"ok"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).ok === false
      ) {
        const errType = (parsed as Record<string, unknown>).error_type;
        return {
          isError: true,
          errorType: typeof errType === "string" && errType ? errType : null,
        };
      }
    } catch {
      // Non-JSON tool output
    }
  }
  return { isError: false, errorType: null };
}

function finiteInt(value: unknown, fallback: number, min: number, max?: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  const clamped = Math.max(min, raw);
  return max !== undefined ? Math.min(max, clamped) : clamped;
}

export class ContextEstimator {
  private readonly _budget: ContextBudget;

  constructor(budget?: ContextBudget) {
    this._budget = budget ?? ContextBudget.default();
  }

  get budget(): ContextBudget {
    return this._budget;
  }

  estimateMessages(
    messages: readonly Record<string, unknown>[],
    options?: { toolSchemas?: readonly Record<string, unknown>[] | null },
  ): ContextEstimate {
    let systemTokens = 0;
    let conversationTokens = 0;
    const schemaTokens = this.estimateToolSchemas(options?.toolSchemas);
    let toolTokens = schemaTokens;
    let systemChars = 0;
    let conversationChars = 0;
    let toolChars = 0;

    for (const message of messages) {
      const [tokens, chars] = this.estimateMessageTokens(message);
      if (message.role === "system") {
        systemTokens += tokens;
        systemChars += chars;
      } else if (message.role === "tool" || Boolean(message.tool_calls)) {
        toolTokens += tokens;
        toolChars += chars;
      } else {
        conversationTokens += tokens;
        conversationChars += chars;
      }
    }

    const estimatedTokens = systemTokens + conversationTokens + toolTokens;
    const estimatedChars = systemChars + conversationChars + toolChars;

    return {
      message_count: messages.length,
      estimated_input_tokens: estimatedTokens,
      estimated_chars: estimatedChars,
      system_tokens: systemTokens,
      conversation_tokens: conversationTokens,
      tool_tokens: toolTokens,
      tool_schema_tokens: schemaTokens,
      over_hard_limit: estimatedTokens >= this._budget.resolvedHardLimitTokens(),
    };
  }

  estimateToolSchemas(toolSchemas?: readonly Record<string, unknown>[] | null): number {
    if (!toolSchemas || toolSchemas.length === 0) return 0;
    return this.estimateMessageTokens({ tools: toolSchemas })[0];
  }

  private estimateMessageTokens(
    message: Record<string, unknown>,
  ): [number, number] {
    const attachments = Array.isArray(message.attachments)
      ? (message.attachments as Array<Record<string, unknown>>)
      : null;
    let imageTokens = 0;
    if (attachments) {
      for (const item of attachments) {
        const w = Number(item.width ?? 0);
        const h = Number(item.height ?? 0);
        imageTokens += Math.ceil(w / 32) * Math.ceil(h / 32) * 2;
      }
    }

    let payload: string;
    if (!("attachments" in message)) {
      try {
        payload = JSON.stringify(message);
      } catch {
        payload = String(message);
      }
    } else {
      const { attachments: _ignored, ...stripped } = message;
      try {
        payload = JSON.stringify(stripped);
      } catch {
        payload = String(stripped);
      }
    }
    const chars = payload.length;
    const tokens = CJK_PATTERN.test(payload) ? Math.ceil(chars / 1.5) : Math.ceil(chars / 3.5);
    return [tokens + imageTokens, chars];
  }
}

export class CompactionHandoffBuilder {
  readonly maxExcerptChars: number;

  constructor(maxExcerptChars = 1200) {
    this.maxExcerptChars = maxExcerptChars;
  }

  render(
    previousHandoff: string,
    messages: readonly Record<string, unknown>[],
    toolLines: readonly string[],
    realUsers?: readonly string[],
    toolRecords?: readonly Record<string, unknown>[],
  ): string {
    const pinnedUsers = realUsers ?? CompactionHandoffBuilder.realUserContents(messages);
    const lastAssistant = CompactionHandoffBuilder.lastContent(messages, "assistant");
    const lines: string[] = [
      "Context compacted.",
      "This is a deterministic handoff generated from persisted session events.",
    ];
    if (previousHandoff) {
      lines.push("", "Previous compact handoff:", this.excerpt(previousHandoff));
    }
    if (pinnedUsers.length > 0) {
      const pinned = pinnedUsers.slice(-3);
      lines.push(
        "",
        pinned.length < pinnedUsers.length
          ? `User's original requests (verbatim, latest ${pinned.length} of ${pinnedUsers.length}; earlier omitted):`
          : "User's original requests (verbatim):",
        ...pinned.map(text => `<user_request>\n${this.excerpt(text)}\n</user_request>`),
      );
    }
    if (lastAssistant) {
      lines.push("", "Latest assistant message:", this.excerpt(lastAssistant));
    }
    if (toolLines.length > 0) {
      lines.push("", "Tool calls:", ...toolLines);
    }
    if (lines.length === 2) {
      lines.push("No prior conversational messages were available in the compacted range.");
    }
    lines.push("", ...CompactionHandoffBuilder.activeTruthLines(messages, toolRecords ?? [], previousHandoff));
    return lines.join("\n");
  }

  private static readonly ACTIVE_TRUTH_PATH_LIMIT = 40;

  /** Deterministic `## Active Truth & Superseded Artifacts` extract: carries
   * forward still-valid entries from any prior handoff, skips failed or
   * unexecuted tool calls, scans both projected `tool_calls` and raw
   * `meta.tool_calls` with normalized paths, evicts stale freeform entries for
   * newly mutated paths, merges latest mutations per file path, and caps path
   * lists so multi-round handoffs stay bounded. */
  static activeTruthLines(
    messages: readonly Record<string, unknown>[],
    toolRecords: readonly Record<string, unknown>[],
    previousHandoff = "",
  ): string[] {
    const records = new Map<string, Record<string, unknown>>();
    for (const record of toolRecords) {
      if (record && typeof record === "object" && record.id) {
        records.set(String(record.id), record);
      }
    }
    const missingToolCallIds = new Set<string>();
    for (const message of messages) {
      if (
        message &&
        typeof message === "object" &&
        message.role === "tool" &&
        message.tool_call_id &&
        message.content === MISSING_TOOL_RESULT_CONTENT
      ) {
        missingToolCallIds.add(String(message.tool_call_id));
      }
    }

    const prior = CompactionHandoffBuilder.extractPreviousActiveTruth(previousHandoff);
    const mutations: Array<{ path: string; name: string }> = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const projectedCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const meta = (message.meta || message._rind_meta) as Record<string, unknown> | undefined;
      const metaCalls = Array.isArray(meta?.tool_calls) ? (meta!.tool_calls as unknown[]) : [];
      const seenCallIds = new Set<string>();
      const combinedCalls: Array<{ id: string; name: string; rawArgs: unknown; argsObj: unknown }> = [];

      for (const call of projectedCalls) {
        if (!call || typeof call !== "object") continue;
        const rec = call as Record<string, unknown>;
        const id = String(rec.id ?? rec.call_id ?? "");
        const fn = rec.function as Record<string, unknown> | undefined;
        const name = String(fn?.name ?? rec.name ?? "");
        if (!id) continue;
        seenCallIds.add(id);
        combinedCalls.push({
          id,
          name,
          rawArgs: fn?.arguments ?? rec.raw_args ?? null,
          argsObj: rec.args ?? null,
        });
      }
      for (const call of metaCalls) {
        if (!call || typeof call !== "object") continue;
        const rec = call as Record<string, unknown>;
        const id = String(rec.id ?? rec.call_id ?? "");
        const fn = rec.function as Record<string, unknown> | undefined;
        const name = String(rec.name ?? fn?.name ?? "");
        if (!id || seenCallIds.has(id)) continue;
        seenCallIds.add(id);
        combinedCalls.push({
          id,
          name,
          rawArgs: rec.raw_args ?? fn?.arguments ?? null,
          argsObj: rec.args ?? null,
        });
      }

      for (const call of combinedCalls) {
        const toolRecord = records.get(call.id);
        // Interrupted/unexecuted tool calls have no record in `tool_calls.jsonl`
        // (and/or a synthesized MISSING_TOOL_RESULT_CONTENT row): never mark them ACTIVE.
        if ((records.size > 0 && !toolRecord) || missingToolCallIds.has(call.id)) continue;
        if (CompactionHandoffBuilder.isFailedToolRecord(toolRecord)) continue;
        const name = call.name || String(toolRecord?.name || "");
        if (name !== "write_file" && name !== "edit_file") continue;
        let rawPath =
          CompactionHandoffBuilder.pathFromRawArgs(call.rawArgs) ||
          CompactionHandoffBuilder.pathFromArgsObj(call.argsObj);
        if (!rawPath) {
          for (const mc of metaCalls) {
            if (mc && typeof mc === "object" && String((mc as Record<string, unknown>).id ?? "") === call.id) {
              rawPath =
                CompactionHandoffBuilder.pathFromRawArgs((mc as Record<string, unknown>).raw_args) ||
                CompactionHandoffBuilder.pathFromArgsObj((mc as Record<string, unknown>).args);
              if (rawPath) break;
            }
          }
        }
        if (!rawPath && toolRecord) {
          rawPath =
            CompactionHandoffBuilder.pathFromRawArgs(toolRecord.raw_args) ||
            CompactionHandoffBuilder.pathFromArgsObj(toolRecord.args);
        }
        const normalizedPath = CompactionHandoffBuilder.normalizeArtifactPath(rawPath);
        if (normalizedPath) {
          mutations.push({ path: normalizedPath, name });
        }
      }
    }

    const latest = new Map<string, string>(prior.latest);
    const overwritten = new Set<string>(prior.overwritten);
    const currentMutatedPaths = new Set<string>();
    for (const mutation of mutations) {
      currentMutatedPaths.add(mutation.path);
      if (mutation.name === "write_file") {
        // Refresh insertion order so recency-based capping keeps newly overwritten paths.
        overwritten.delete(mutation.path);
        overwritten.add(mutation.path);
      }
      latest.delete(mutation.path);
      latest.set(mutation.path, mutation.name);
    }

    // Evict any carried-forward freeform ACTIVE entry whose referenced path matches
    // a path newly mutated/overwritten in the current round so stale descriptions
    // never contradict newly recorded mutations for the same file.
    const keptFreeformActive = prior.freeformActive.filter(
      entry => !CompactionHandoffBuilder.freeformEntryMatchesPaths(entry, currentMutatedPaths),
    );

    const lines = ["## Active Truth & Superseded Artifacts"];
    if (
      latest.size === 0 &&
      keptFreeformActive.length === 0 &&
      overwritten.size === 0 &&
      prior.freeformSuperseded.length === 0
    ) {
      lines.push(
        "ACTIVE: No authoritative file mutations were recorded in the compacted range; rely on the user requests and tool records above.",
        "SUPERSEDED / DO NOT USE: None recorded.",
      );
      return lines;
    }

    const limit = CompactionHandoffBuilder.ACTIVE_TRUTH_PATH_LIMIT;
    const allLatest = [...latest.entries()];
    const omittedLatest = Math.max(0, allLatest.length - limit);
    const keptLatest = omittedLatest > 0 ? allLatest.slice(-limit) : allLatest;

    const allOverwritten = [...overwritten];
    const omittedOverwritten = Math.max(0, allOverwritten.length - limit);
    const keptOverwritten = omittedOverwritten > 0 ? allOverwritten.slice(-limit) : allOverwritten;

    const activeEntries = [
      ...keptLatest.map(([filePath, name]) => `- ${filePath} (latest mutation: ${name})`),
      ...(omittedLatest > 0 ? [`- [${omittedLatest} earlier active paths omitted]`] : []),
      ...keptFreeformActive.map(entry => `- ${entry}`),
    ];
    const supersededEntries = [
      ...keptOverwritten.map(filePath => `- versions of ${filePath} written before the latest write_file`),
      ...(omittedOverwritten > 0 ? [`- [${omittedOverwritten} earlier superseded paths omitted]`] : []),
      ...prior.freeformSuperseded.map(entry => `- ${entry}`),
    ];

    lines.push(
      "ACTIVE: files currently authoritative on disk; re-read these instead of trusting summarized numbers:",
      ...(activeEntries.length > 0 ? activeEntries : ["- None recorded."]),
      "SUPERSEDED / DO NOT USE: replaced content that must not be cited again:",
      ...(supersededEntries.length > 0 ? supersededEntries : ["- None recorded."]),
    );
    return lines;
  }

  private static parseActiveTruthHeader(
    rawLine: string,
  ): { section: "active" | "superseded"; inline: string } | null {
    const line = rawLine.trim();
    if (!line) return null;

    // 1. Markdown subsection headings: `### ACTIVE`, `### SUPERSEDED / DO NOT USE`, etc.
    const mdHeading = line.match(/^#{3,6}\s+(.+)$/);
    if (mdHeading) {
      const body = mdHeading[1]!.trim();
      const match = body.match(
        /^(?:\*{1,2}|_{1,2}|["'`])?(SUPERSEDED(?:\s*\/\s*DO NOT USE|\s+(?:FILES|ARTIFACTS))?|ACTIVE(?:\s+(?:FILES|ARTIFACTS))?)(?:(?:\*{1,2}|_{1,2}|["'`])?(?:\s*\([^)]*\))?\s*$|:(?:\*{1,2}|_{1,2}|["'`])?\s*(.*)$|(?:\*{1,2}|_{1,2}|["'`])?(?:\s*\([^)]*\))?\s*:\s*(.*)$)/i,
      );
      if (match) {
        const kind = match[1]!.toUpperCase().startsWith("SUPERSEDED") ? "superseded" : "active";
        const inline = ((match[2] ?? match[3]) ?? "").trim();
        return { section: kind, inline };
      }
      return null;
    }

    // 2. Bullet lines: NEVER switch sections on ordinary bullet sentences like
    //    `- Superseded the old parser with v2...` or `- Active config...`.
    //    Only allow unindented explicit ALL-CAPS subsection labels ending in `:`
    //    (e.g. `- **ACTIVE**:` or `- "SUPERSEDED / DO NOT USE": ...`).
    if (/^[-*•]\s+/.test(line)) {
      if (/^\s{2,}/.test(rawLine)) return null;
      const afterBullet = line.replace(/^[-*•]\s+/, "");
      const bulletLabel = afterBullet.match(
        /^(?:\*{1,2}|_{1,2}|["'`])?(SUPERSEDED(?:\s*\/\s*DO NOT USE)?|ACTIVE)(?::(?:\*{1,2}|_{1,2}|["'`])?|(?:\*{1,2}|_{1,2}|["'`])?(?:\s*\([^)]*\))?\s*:)\s*(.*)$/,
      );
      if (!bulletLabel) return null;
      const kind = bulletLabel[1]!.startsWith("SUPERSEDED") ? "superseded" : "active";
      return { section: kind, inline: (bulletLabel[2] ?? "").trim() };
    }

    // 3. Non-bullet label lines: `ACTIVE`, `ACTIVE:...`, `**ACTIVE**:...`,
    //    `**ACTIVE:** ...`, `SUPERSEDED / DO NOT USE:...`, etc.
    const plainLabel = line.match(
      /^(?:\*{1,2}|_{1,2}|["'`])?(SUPERSEDED(?:\s*\/\s*DO NOT USE)?|ACTIVE)(?:(?:\*{1,2}|_{1,2}|["'`])?(?:\s*\([^)]*\))?\s*$|:(?:\*{1,2}|_{1,2}|["'`])?\s*(.*)$|(?:\*{1,2}|_{1,2}|["'`])?(?:\s*\([^)]*\))?\s*:\s*(.*)$)/i,
    );
    if (plainLabel) {
      const kind = plainLabel[1]!.toUpperCase().startsWith("SUPERSEDED") ? "superseded" : "active";
      const inline = ((plainLabel[2] ?? plainLabel[3]) ?? "").trim();
      return { section: kind, inline };
    }
    return null;
  }

  private static isBoilerplateActiveTruthInline(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    if (trimmed.endsWith(":")) return true;
    if (/^[\(\[]?\s*(?:none(?:\s+(?:recorded|yet|found|applicable))?|n\/a)\s*[\)\]]?\.?$/i.test(trimmed)) {
      return true;
    }
    if (/^no\s+(?:authoritative|active|superseded|replaced)\b/i.test(trimmed)) {
      return true;
    }
    if (
      /^(?:files\s+(?:currently|that\s+are(?:\s+currently)?)\s+authoritative\s+on\s+disk|replaced\s+content\s+that\s+must\s+not\s+be\s+cited|files,\s+old\s+versions,\s+and\s+falsified\s+hypotheses)\b/i.test(
        trimmed,
      )
    ) {
      return true;
    }
    return false;
  }

  private static cleanPathToken(raw: string): string {
    let token = raw.trim();
    token = token.replace(/^[`"'*_(<\[]+/, "").replace(/[`"'*_)>\].,;:!?]+$/, "");
    token = token.replace(/:\d+(?:[:\-]\d+)*$/, "");
    return CompactionHandoffBuilder.normalizeArtifactPath(token);
  }

  private static looksLikeFilePath(rawToken: string): boolean {
    const stripped = rawToken
      .trim()
      .replace(/^[`"'*_(<\[]+/, "")
      .replace(/[`"'*_)>\].,;:!?]+$/, "")
      .replace(/:\d+(?:[:\-]\d+)*$/, "");
    if (!stripped) return false;
    return stripped.includes("/") || stripped.includes("\\") || /^[^\s/\\]+\.[A-Za-z0-9]{1,10}$/.test(stripped);
  }

  private static freeformEntryMatchesPaths(entry: string, targetPaths: ReadonlySet<string>): boolean {
    if (targetPaths.size === 0) return false;
    const trimmed = entry.trim();
    if (!trimmed) return false;

    const leadingLink = trimmed.match(/^\[[^\]]*\]\(([^)\s]+)\)/);
    if (leadingLink) {
      const norm = CompactionHandoffBuilder.cleanPathToken(leadingLink[1]!);
      return Boolean(norm && targetPaths.has(norm));
    }

    const leadingCode = trimmed.match(/^`([^`\n]+)`/);
    if (leadingCode) {
      const norm = CompactionHandoffBuilder.cleanPathToken(leadingCode[1]!);
      if (norm) {
        if (targetPaths.has(norm)) return true;
        if (CompactionHandoffBuilder.looksLikeFilePath(leadingCode[1]!)) return false;
      }
    }

    const leadingTokenMatch = trimmed.match(/^([^\s(,;—–]+)/);
    if (leadingTokenMatch) {
      const rawLeading = leadingTokenMatch[1]!;
      const norm = CompactionHandoffBuilder.cleanPathToken(rawLeading);
      if (norm && targetPaths.has(norm)) return true;
      if (CompactionHandoffBuilder.looksLikeFilePath(rawLeading)) return false;
    }

    for (const m of trimmed.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const norm = CompactionHandoffBuilder.cleanPathToken(m[1]!);
      if (norm && targetPaths.has(norm)) return true;
    }
    for (const m of trimmed.matchAll(/`([^`\n]+)`/g)) {
      const norm = CompactionHandoffBuilder.cleanPathToken(m[1]!);
      if (norm && targetPaths.has(norm)) return true;
    }
    for (const token of trimmed.split(/\s+/)) {
      if (!CompactionHandoffBuilder.looksLikeFilePath(token)) continue;
      const norm = CompactionHandoffBuilder.cleanPathToken(token);
      if (norm && targetPaths.has(norm)) return true;
    }
    return false;
  }

  private static extractPreviousActiveTruth(previousHandoff: string): {
    latest: Map<string, string>;
    overwritten: Set<string>;
    freeformActive: string[];
    freeformSuperseded: string[];
  } {
    const latest = new Map<string, string>();
    const overwritten = new Set<string>();
    const freeformActive: string[] = [];
    const freeformSuperseded: string[] = [];
    if (!previousHandoff) {
      return { latest, overwritten, freeformActive, freeformSuperseded };
    }
    const headingRe = /(?:^|\n)##\s*Active Truth\s*&\s*Superseded Artifacts[^\n]*\n/gi;
    const matches = Array.from(previousHandoff.matchAll(headingRe));
    if (matches.length === 0) {
      return { latest, overwritten, freeformActive, freeformSuperseded };
    }
    const lastMatch = matches[matches.length - 1]!;
    const bodyStart = (lastMatch.index ?? 0) + lastMatch[0].length;
    const rest = previousHandoff.slice(bodyStart);
    const stopMatch = rest.match(
      /\n(?:##\s|Plan state at compact boundary:|Image snapshots\b|Managed task references\b|Images were not re-examined\b)/i,
    );
    const block = stopMatch && stopMatch.index !== undefined ? rest.slice(0, stopMatch.index) : rest;

    let section: "none" | "active" | "superseded" = "none";
    const seenFreeActive = new Set<string>();
    const seenFreeSuperseded = new Set<string>();
    const pathRe = /^(.+?)(?:\s*\(latest mutation:\s*(write_file|edit_file)\))?\s*$/;
    const omittedNoteRe = /^\[\d+\s+earlier\s+(?:active|superseded)\s+paths?\s+omitted\b/i;

    const recordItem = (targetSection: "active" | "superseded", rawItem: string): void => {
      const item = rawItem.trim().replace(/^[-*•]\s+/, "").trim();
      if (!item || /^none(?:\s+recorded)?\.?$/i.test(item) || omittedNoteRe.test(item)) return;
      if (targetSection === "active") {
        const det = item.match(pathRe);
        if (det && det[2]) {
          const norm = CompactionHandoffBuilder.normalizeArtifactPath(det[1]!);
          if (norm) {
            latest.delete(norm);
            latest.set(norm, det[2]!);
          }
        } else if (!seenFreeActive.has(item) && freeformActive.length < 30) {
          seenFreeActive.add(item);
          freeformActive.push(item);
        }
      } else {
        const det = item.match(/^versions of\s+(.+?)\s+written before the latest write_file\s*$/);
        if (det) {
          const norm = CompactionHandoffBuilder.normalizeArtifactPath(det[1]!);
          if (norm) {
            overwritten.delete(norm);
            overwritten.add(norm);
          }
        } else if (!seenFreeSuperseded.has(item) && freeformSuperseded.length < 30) {
          seenFreeSuperseded.add(item);
          freeformSuperseded.push(item);
        }
      }
    };

    for (const rawLine of block.split("\n")) {
      const line = rawLine.trim();
      if (!line || line === "[excerpt_truncated]") continue;
      const header = CompactionHandoffBuilder.parseActiveTruthHeader(rawLine);
      if (header) {
        section = header.section;
        if (header.inline && !CompactionHandoffBuilder.isBoilerplateActiveTruthInline(header.inline)) {
          recordItem(section, header.inline);
        }
        continue;
      }
      const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
      if (!bulletMatch || section === "none") continue;
      recordItem(section, bulletMatch[1]!);
    }
    // A truncated prior excerpt can leave a bare path that is already tracked
    // as a deterministic entry; keep it out of the freeform list.
    const isKnownPath = (entry: string): boolean => {
      const norm = CompactionHandoffBuilder.normalizeArtifactPath(entry);
      return Boolean(norm && (latest.has(norm) || overwritten.has(norm)));
    };
    return {
      latest,
      overwritten,
      freeformActive: freeformActive.filter(entry => !isKnownPath(entry)),
      freeformSuperseded: freeformSuperseded.filter(entry => !isKnownPath(entry)),
    };
  }

  private static isFailedToolRecord(record: Record<string, unknown> | undefined): boolean {
    if (!record) return false;
    if (record.ok === false) return true;
    if (record.ok === true) return false;
    const result = record.result;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      if ((result as Record<string, unknown>).ok === false) return true;
    }
    const modelContent = record.model_content;
    if (typeof modelContent === "string" && modelContent.trimStart().startsWith("{") && modelContent.includes('"ok"')) {
      try {
        const parsed = JSON.parse(modelContent);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).ok === false) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  private static normalizeArtifactPath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return "";
    const posix = trimmed.replace(/\\/g, "/");
    const normalized = path.posix.normalize(posix);
    return normalized === "." ? "" : normalized;
  }

  private static pathFromArgsObj(args: unknown): string {
    if (!args || typeof args !== "object" || Array.isArray(args)) return "";
    const rec = args as Record<string, unknown>;
    for (const key of ["path", "file_path", "target_path"]) {
      const value = rec[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return "";
  }

  private static pathFromRawArgs(raw: unknown): string {
    if (typeof raw !== "string" || !raw) return "";
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return CompactionHandoffBuilder.pathFromArgsObj(parsed);
    } catch {}
    return "";
  }

  renderToolLines(
    toolIds: readonly string[],
    toolRecords: readonly Record<string, unknown>[],
  ): string[] {
    const records = new Map<string, Record<string, unknown>>();
    for (const record of toolRecords) {
      if (record && typeof record === "object" && record.id) {
        records.set(String(record.id), record);
      }
    }
    const lines: string[] = [];
    let slice = toolIds;
    if (slice.length > 20) {
      lines.push(`- [${slice.length - 20} earlier tool calls omitted]`);
      slice = slice.slice(-20);
    }
    for (const callId of slice) {
      const rec = records.get(callId) ?? {};
      const suffix = rec.error_type ? `, error_type=${String(rec.error_type)}` : "";
      const okStr = rec.ok === true ? "true" : rec.ok === false ? "false" : "unknown";
      lines.push(`- ${callId}: ${String(rec.name || "unknown")}, ok=${okStr}${suffix}`);
    }
    return lines;
  }

  collectToolCallIds(messages: readonly Record<string, unknown>[]): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const appendId = (callId: unknown): void => {
      if (!callId) return;
      const text = String(callId);
      if (!seen.has(text)) {
        seen.add(text);
        ordered.push(text);
      }
    };
    for (const message of messages) {
      if (message.role === "tool") {
        appendId(message.tool_call_id);
      }
      if (message.meta && typeof message.meta === "object") {
        for (const id of extractToolCallIds((message.meta as Record<string, unknown>).tool_calls)) {
          appendId(id);
        }
      }
      for (const id of extractToolCallIds(message.tool_calls)) {
        appendId(id);
      }
    }
    return ordered;
  }

  latestBoundaryIndex(messages: readonly Record<string, unknown>[]): number {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (isCompactBoundaryMessage(messages[i]!)) {
        return i;
      }
    }
    return -1;
  }

  digest(
    messages: readonly Record<string, unknown>[],
    previousCompaction?: Record<string, unknown> | null,
  ): string {
    const payload = {
      previous_compaction_id: previousCompaction?.id ?? null,
      source_messages: messages,
    };
    const text = JSON.stringify(payload);
    return createHash("sha1").update(text, "utf8").digest("hex");
  }

  static previousHandoff(compaction?: Record<string, unknown> | null): string {
    if (!compaction || typeof compaction !== "object") return "";
    const handoff = compaction.handoff_message;
    if (!handoff || typeof handoff !== "object") return "";
    const content = (handoff as Record<string, unknown>).content;
    return typeof content === "string" ? content : "";
  }

  static realUserContents(messages: readonly Record<string, unknown>[]): string[] {
    const texts: string[] = [];
    for (const message of messages) {
      if (!isRealUserMessage(message)) continue;
      if (typeof message.content !== "string" || !message.content.trim()) continue;
      texts.push(message.content);
    }
    return texts;
  }

  private static lastContent(messages: readonly Record<string, unknown>[], role: string): string {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      const meta = msg.meta as Record<string, unknown> | undefined;
      const hasToolCalls =
        (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) ||
        (Array.isArray(meta?.tool_calls) && (meta!.tool_calls as unknown[]).length > 0);
      if (msg.role !== role || (role === "assistant" && hasToolCalls)) continue;
      const content = msg.content;
      if (typeof content === "string" && content.trim()) {
        return content;
      }
    }
    return "";
  }

  private excerpt(text: string): string {
    if (text.length <= this.maxExcerptChars) return text;
    const half = Math.max(1, Math.floor((this.maxExcerptChars - 42) / 2));
    return `${text.slice(0, half).trimEnd()}\n[excerpt_truncated]\n${text.slice(-half).trimStart()}`;
  }
}

function truncateForBudget(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  const head = Math.max(1, Math.floor(limit / 2));
  const tail = Math.max(1, limit - head);
  return `${text.slice(0, head)}\n[... ${omitted} characters omitted for summary budget ...]\n${text.slice(-tail)}`;
}

export class CompactionService {
  readonly policyVersion: string;
  readonly maxExcerptChars: number;
  readonly planSnapshotProvider: ((sessionBase: string | null) => string) | null;
  readonly usageRecorder: ((record: Record<string, unknown>) => unknown) | null;
  private readonly _estimator = new ContextEstimator();

  constructor(options?: {
    policyVersion?: string;
    maxExcerptChars?: number;
    planSnapshotProvider?: ((sessionBase: string | null) => string) | null;
    usageRecorder?: ((record: Record<string, unknown>) => unknown) | null;
  }) {
    this.policyVersion = options?.policyVersion ?? "compact_boundary_v3";
    this.maxExcerptChars = options?.maxExcerptChars ?? 2000;
    this.planSnapshotProvider = options?.planSnapshotProvider ?? null;
    this.usageRecorder = options?.usageRecorder ?? null;
  }

  async compactAsync(
    session: JsonlSessionStore,
    contextMessages: Record<string, unknown>[],
    chatClient: ChatClient,
    options?: {
      reason?: string;
      phase?: string;
      diagnostics?: Record<string, unknown> | null;
      contextStats?: Record<string, unknown> | null;
      cancellationToken?: CancellationToken | null;
      prepareMessages?: ((messages: Record<string, unknown>[], opts?: { compact?: boolean }) => Promise<Record<string, unknown>[]>) | null;
      taskReferences?: Record<string, unknown>[] | null;
    },
  ): Promise<Record<string, unknown>> {
    const reason = options?.reason ?? "manual";
    const phase = options?.phase ?? "manual";
    const diagnostics = options?.diagnostics ?? null;
    const contextStats = options?.contextStats ?? null;
    const cancellationToken = options?.cancellationToken ?? null;
    const prepareMessages = options?.prepareMessages ?? null;
    const taskReferences = options?.taskReferences ?? null;

    if (cancellationToken?.isCancelled) {
      throw new CancelledError(cancellationToken.reason);
    }
    const createdAt = new Date().toISOString();
    const rawMessages = await this.loadRawMessages(session, contextMessages);
    const toolRecords = await this.loadToolRecords(session);
    const previous = await this.loadLatestCompaction(session);
    const stats = contextStats ?? {};
    const window = positiveInt(stats.context_window_tokens, DEFAULT_CONTEXT_WINDOW_TOKENS);

    const systemRow = rawMessages.find(m => m && m.role === "system" && typeof m.content === "string");
    const systemPrompt = typeof systemRow?.content === "string" ? systemRow.content : "";
    let record = this.buildCompaction(rawMessages, {
      toolRecords,
      previousCompaction: previous,
      createdAt,
      reason,
      phase,
      diagnostics,
      strategy: "deterministic_fallback",
      systemPrompt,
      // Only auto compaction keeps the recent-turn tail window; manual /compact
      // and overflow recovery must full-fold to guarantee headroom.
      keepRecentTokens: reason === "auto" ? this.tailWindowTokens(window) : 0,
    });

    const corpus = this.buildCompressionCorpus(contextMessages);
    let cut = (record.source as { message_end_index_exclusive: number }).message_end_index_exclusive;
    let recentStart = this.matchRecentStartFromTail(corpus, rawMessages, cut);
    for (const msg of corpus) {
      delete msg.id;
    }

    if (
      (cut < rawMessages.length &&
        !this.isValidCompactionBoundary(rawMessages, toolRecords, record, systemPrompt)) ||
      (recentStart < corpus.length &&
        (imageBudgetExceeded(corpus.slice(recentStart)) ||
          this._estimator.estimateMessages(corpus.slice(recentStart)).estimated_input_tokens >=
            Math.max(1, Math.floor(window / 2))))
    ) {
      record = this.buildCompaction(rawMessages, {
        toolRecords,
        previousCompaction: previous,
        createdAt,
        reason,
        phase,
        diagnostics,
        strategy: "deterministic_fallback",
        systemPrompt,
        keepRecentTokens: 0,
      });
      cut = (record.source as { message_end_index_exclusive: number }).message_end_index_exclusive;
      recentStart = corpus.length;
    }

    let effectiveWindow = window;
    let messages: Record<string, unknown>[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const maxOutputTokens = Math.max(1, Math.min(8192, Math.floor(effectiveWindow / 10)));
      messages = this.prepareSummaryRequest(corpus, recentStart, effectiveWindow, maxOutputTokens);
      if (cancellationToken?.isCancelled) {
        throw new CancelledError(cancellationToken.reason);
      }
      if (prepareMessages) {
        messages = await prepareMessages(messages, { compact: true });
      }
      try {
        const response = await chatClient.create(messages, null, cancellationToken, {
          maxOutputTokens,
          reasoningEffort: "low",
        });
        const usage = this.samplingUsage(response, contextStats);
        if (usage) {
          record.usage = usage;
          const usageError = await this.tryPersistSamplingUsage(session, usage);
          if (usageError) {
            record.usage_persist_error = usageError;
          }
          this.recordUsage(session, usage);
        }
        const content = this.assistantContent(response).trim();
        if (!content) {
          throw new Error("compact model returned empty handoff");
        }
        record.strategy = "llm_inline";
        record.handoff_message = { role: "assistant", content };
        break;
      } catch (exc) {
        if (exc instanceof CancelledError || cancellationToken?.isCancelled) {
          throw exc instanceof CancelledError ? exc : new CancelledError(cancellationToken?.reason);
        }
        if (
          exc instanceof ProviderError &&
          exc.code === "context_length_exceeded" &&
          attempt < 2 &&
          effectiveWindow > 2048
        ) {
          effectiveWindow = Math.max(2048, Math.floor((effectiveWindow * 2) / 3));
          continue;
        }
        record.strategy = "deterministic_fallback";
        const err = exc as Error & { status?: string };
        const fallbackErr: Record<string, string> = {
          type: err.name || "Error",
          message: err.message || String(exc),
        };
        if (err.status) {
          fallbackErr.status = String(err.status);
        }
        record.fallback_error = fallbackErr;
        break;
      }
    }

    const handoffMessage = record.handoff_message as { role: string; content: string };
    if (corpus.some(m => Array.isArray(m.attachments) && m.attachments.length > 0)) {
      if (
        record.strategy !== "llm_inline" ||
        !messages.some(m => Array.isArray(m.images) && m.images.length > 0)
      ) {
        handoffMessage.content +=
          "\nImages were not re-examined for this summary; only prior observations were used.";
      }
    }
    const compactedCalls = new Set<string>();
    for (const msg of rawMessages.slice(0, cut)) {
      for (const cid of this.toolCallIds(msg)) compactedCalls.add(cid);
    }
    const references = new Set<string>();
    for (const msg of [
      ...rawMessages.slice(0, cut),
      ...toolRecords.filter(r => r.id && compactedCalls.has(String(r.id))),
    ]) {
      const attachments = Array.isArray(msg.attachments)
        ? (msg.attachments as Array<Record<string, unknown>>)
        : [];
      for (const item of attachments) {
        if (typeof item.path === "string" && item.path) {
          references.add(item.path);
        }
      }
    }
    if (references.size > 0 && session.sessionBasePath) {
      const paths = Array.from(references)
        .sort()
        .map(p => path.resolve(session.sessionBasePath!, p).replace(/\\/g, "/"));
      handoffMessage.content +=
        "\n\nImage snapshots (use read_file for details):\n" + paths.join("\n");
    }
    if (this.planSnapshotProvider) {
      this.appendActivePlanSnapshot(record, session.sessionBasePath);
    }
    if (taskReferences && taskReferences.length > 0) {
      handoffMessage.content +=
        "\n\nManaged task references (runtime facts):\n" + JSON.stringify(taskReferences);
    }
    if (cancellationToken?.isCancelled) {
      throw new CancelledError(cancellationToken.reason);
    }
    if (!this.isValidCompactionBoundary(rawMessages, toolRecords, record, systemPrompt)) {
      throw new PersistenceError(
        "Refused to persist compaction boundary: resulting continuation boundary is invalid.",
        { code: "invalid_compaction_boundary" },
      );
    }
    try {
      return await session.persistCompaction(record);
    } catch (exc) {
      const err = exc as Error;
      throw new PersistenceError(
        `Failed to persist compaction boundary: ${err.message || String(exc)}`,
        { code: err.name || "Error", cause: exc },
      );
    }
  }

  buildCompaction(
    messages: Record<string, unknown>[],
    options?: {
      toolRecords?: Record<string, unknown>[] | null;
      previousCompaction?: Record<string, unknown> | null;
      createdAt?: string | null;
      reason?: string;
      phase?: string;
      diagnostics?: Record<string, unknown> | null;
      handoffMessages?: Record<string, unknown>[] | null;
      strategy?: string;
      keepRecentTokens?: number;
      systemPrompt?: string;
    },
  ): Record<string, unknown> {
    const handoffBuilder = new CompactionHandoffBuilder(this.maxExcerptChars);
    const created = options?.createdAt || new Date().toISOString();
    const boundaryIndex = handoffBuilder.latestBoundaryIndex(messages);
    const sourceStart = this.resolveSourceStart(messages, boundaryIndex, options?.previousCompaction);
    const toolRecords = options?.toolRecords ?? [];
    let sourceEnd = this.retentionCut(
      messages,
      sourceStart,
      toolRecords,
      options?.keepRecentTokens ?? 0,
    );
    const previousHandoff = CompactionHandoffBuilder.previousHandoff(options?.previousCompaction);
    const id = randomUUID().replace(/-/g, "");

    const buildRecordForEnd = (endIndex: number): Record<string, unknown> => {
      const sourceMessages = messages
        .slice(sourceStart, endIndex)
        .filter(m => !isCompactBoundaryMessage(m))
        .map(m => ({ ...m }));
      // Never leak retained tail messages into fallback handoff, toolIds, or
      // history_digest when a tail window is preserved (`endIndex < messages.length`).
      const corpusSource =
        endIndex < messages.length ? sourceMessages : (options?.handoffMessages ?? sourceMessages);
      const corpusMessages = this.buildCompressionCorpus(corpusSource);
      const toolIds = handoffBuilder.collectToolCallIds(corpusMessages);
      const toolLines = handoffBuilder.renderToolLines(toolIds, toolRecords);
      const realUsers = CompactionHandoffBuilder.realUserContents(sourceMessages);
      const handoff = handoffBuilder.render(
        previousHandoff,
        corpusMessages,
        toolLines,
        realUsers,
        toolRecords,
      );
      const source = {
        message_start_index: sourceStart,
        message_end_index_exclusive: endIndex,
        tool_call_ids: toolIds,
        history_digest: handoffBuilder.digest(corpusMessages, options?.previousCompaction),
      };
      const record: Record<string, unknown> = {
        id,
        created_at: created,
        strategy: options?.strategy ?? "manual_deterministic",
        reason: options?.reason ?? "manual",
        phase: options?.phase ?? "manual",
        policy_version: this.policyVersion,
        source,
        continuation_user_message: {
          role: "user",
          content: COMPACT_CONTINUATION_USER_CONTENT,
        },
        handoff_message: {
          role: "assistant",
          content: handoff,
        },
        usage: {},
      };
      if (options?.diagnostics) {
        record.diagnostics = { ...options.diagnostics };
      }
      return record;
    };

    let record = buildRecordForEnd(sourceEnd);
    if (
      sourceEnd < messages.length &&
      !this.isValidCompactionBoundary(messages, toolRecords, record, options?.systemPrompt ?? "")
    ) {
      sourceEnd = messages.length;
      record = buildRecordForEnd(sourceEnd);
    }
    return record;
  }

  private resolveSourceStart(
    messages: readonly Record<string, unknown>[],
    boundaryIndex: number,
    previousCompaction?: Record<string, unknown> | null,
  ): number {
    if (boundaryIndex < 0) return 0;
    const defaultStart = boundaryIndex + 1;
    if (!previousCompaction || typeof previousCompaction !== "object") {
      return defaultStart;
    }
    const boundaryMeta = messages[boundaryIndex]?.meta as Record<string, unknown> | undefined;
    const boundaryCompactId =
      boundaryMeta && typeof boundaryMeta === "object" ? String(boundaryMeta.compact_id || "") : "";
    const prevId = String(previousCompaction.id || "");
    if (boundaryCompactId && prevId && boundaryCompactId !== prevId) {
      return defaultStart;
    }
    const prevSource = previousCompaction.source as Record<string, unknown> | undefined;
    const prevEnd =
      prevSource && typeof prevSource === "object" && !Array.isArray(prevSource)
        ? prevSource.message_end_index_exclusive
        : undefined;
    if (
      typeof prevEnd === "number" &&
      Number.isInteger(prevEnd) &&
      prevEnd >= 0 &&
      prevEnd < boundaryIndex
    ) {
      // Previous compaction retained a tail window [prevEnd, boundaryIndex);
      // start from prevEnd so those retained turns are included in sizing and
      // never dropped in subsequent compactions.
      return prevEnd;
    }
    return defaultStart;
  }

  private matchRecentStartFromTail(
    corpus: readonly Record<string, unknown>[],
    rawMessages: readonly Record<string, unknown>[],
    cut: number,
  ): number {
    if (cut >= rawMessages.length || corpus.length === 0) {
      return corpus.length;
    }
    const retained = rawMessages
      .slice(cut)
      .filter(m => !isCompactBoundaryMessage(m) && m.role !== "system");
    if (retained.length === 0) {
      return corpus.length;
    }
    const retainedIds = new Set(retained.map(m => (m.id ? String(m.id) : "")).filter(Boolean));
    const retainedCalls = new Set<string>();
    for (const msg of retained) {
      for (const cid of this.toolCallIds(msg)) retainedCalls.add(cid);
      if (msg.role === "tool" && msg.tool_call_id) {
        retainedCalls.add(String(msg.tool_call_id));
      }
    }
    const matchesRetained = (m: Record<string, unknown>): boolean => {
      const mid = m.id ? String(m.id) : "";
      if (mid && retainedIds.has(mid)) return true;
      if (
        m.role === "tool" &&
        m.tool_call_id &&
        retainedCalls.has(String(m.tool_call_id)) &&
        (!mid || mid === String(m.tool_call_id))
      ) {
        return true;
      }
      return false;
    };
    let recentStart = corpus.length;
    for (let i = corpus.length - 1; i >= 0; i -= 1) {
      if (matchesRetained(corpus[i]!)) {
        recentStart = i;
      } else {
        break;
      }
    }
    return recentStart;
  }

  private isValidCompactionBoundary(
    rawMessages: readonly Record<string, unknown>[],
    toolRecords: readonly Record<string, unknown>[],
    record: Record<string, unknown>,
    systemPrompt = "",
  ): boolean {
    const candidateId = String(record.id || "candidate");
    const candidateCompaction: Record<string, unknown> = { ...record, id: candidateId };
    const normalizedMessages = rawMessages.map(msg => {
      if (
        msg &&
        typeof msg === "object" &&
        msg.role === "assistant" &&
        Array.isArray(msg.tool_calls) &&
        msg.tool_calls.length > 0 &&
        !(
          msg.meta &&
          typeof msg.meta === "object" &&
          Array.isArray((msg.meta as Record<string, unknown>).tool_calls)
        )
      ) {
        const metaCalls = (msg.tool_calls as Array<Record<string, unknown>>).map(call => {
          const fn = call?.function as Record<string, unknown> | undefined;
          return {
            id: String(call?.id ?? ""),
            name: String(fn?.name ?? call?.name ?? ""),
            raw_args: typeof fn?.arguments === "string" ? fn.arguments : "{}",
          };
        });
        return {
          ...msg,
          meta: {
            ...(msg.meta && typeof msg.meta === "object" ? (msg.meta as Record<string, unknown>) : {}),
            tool_calls: metaCalls,
          },
        };
      }
      return msg;
    });
    const syntheticBoundary: Record<string, unknown> = {
      role: "assistant",
      content: "",
      meta: { kind: COMPACT_BOUNDARY_KIND, compact_id: candidateId },
    };
    const withBoundary = [...normalizedMessages, syntheticBoundary];
    try {
      const internalProjected = projectMessages(
        withBoundary,
        toolRecords,
        [candidateCompaction],
        systemPrompt,
        { includeInternal: true, compacted: true },
      );
      if (!validateCompactHandoffBoundary(internalProjected).ok) return false;
      const visibleProjected = projectMessages(
        withBoundary,
        toolRecords,
        [candidateCompaction],
        systemPrompt,
        { includeInternal: false, compacted: true },
      );
      return validateCompactHandoffBoundary(visibleProjected).ok;
    } catch {
      return false;
    }
  }

  buildCompressionCorpus(contextMessages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
    const corpus: Record<string, unknown>[] = [];
    for (const message of contextMessages) {
      if (!message || typeof message !== "object") continue;
      if (isCompactBoundaryMessage(message) || message.role === "system") continue;
      const item = stripInternalMessageFields(message);
      delete item.reasoning_content;
      corpus.push(item);
    }
    return corpus;
  }

  private retentionCut(
    messages: Record<string, unknown>[],
    sourceStart: number,
    toolRecords: Record<string, unknown>[],
    keepRecentTokens: number,
  ): number {
    const turns = this.retentionTurns(messages, sourceStart);
    if (turns.length === 0 || keepRecentTokens <= 0) {
      return messages.length;
    }
    const toolMap = new Map<string, Record<string, unknown>>();
    for (const rec of toolRecords) {
      if (rec && typeof rec === "object" && rec.id) {
        toolMap.set(String(rec.id), rec);
      }
    }

    // Hydrate copied rows from toolRecords (model_content + attachments) AND
    // synthesize any missingToolMessages (tool_calls without a role:"tool" row
    // yet in messages.jsonl) so tail-window token and image-budget sizing match
    // the real post-compaction projection without mutating raw messages.
    const hydrateTurn = (start: number, end: number): Record<string, unknown>[] => {
      const slice = messages.slice(start, end);
      const presentToolRows = new Set<string>();
      for (const m of slice) {
        if (m.role === "tool" && m.tool_call_id) {
          presentToolRows.add(String(m.tool_call_id));
        }
      }
      const hydrated: Record<string, unknown>[] = [];
      const emittedCallIds = new Set<string>();
      for (const m of slice) {
        if (!m || typeof m !== "object" || isCompactBoundaryMessage(m)) continue;
        if (m.role === "tool") {
          const cid = String(m.tool_call_id || "");
          if (cid && emittedCallIds.has(cid)) continue;
          const rec = cid ? toolMap.get(cid) : undefined;
          const copy: Record<string, unknown> = { ...m };
          if (rec && typeof rec.model_content === "string") {
            copy.content = rec.model_content;
          }
          if (rec && Array.isArray(rec.attachments) && rec.attachments.length > 0) {
            copy.attachments = rec.attachments;
          }
          hydrated.push(copy);
          if (cid) emittedCallIds.add(cid);
          continue;
        }
        hydrated.push({ ...m });
        if (m.role === "assistant") {
          for (const cid of this.toolCallIds(m)) {
            if (!cid || emittedCallIds.has(cid) || presentToolRows.has(cid)) continue;
            const rec = toolMap.get(cid);
            if (rec) {
              const synthetic: Record<string, unknown> = {
                role: "tool",
                tool_call_id: cid,
                content: typeof rec.model_content === "string" ? rec.model_content : "",
              };
              if (Array.isArray(rec.attachments) && rec.attachments.length > 0) {
                synthetic.attachments = rec.attachments;
              }
              hydrated.push(synthetic);
            } else {
              hydrated.push({
                role: "tool",
                tool_call_id: cid,
                content: MISSING_TOOL_RESULT_CONTENT,
              });
            }
            emittedCallIds.add(cid);
          }
        }
      }
      return hydrated;
    };

    let [retainedStart, retainedEnd] = turns[turns.length - 1]!;
    const lastHydrated = hydrateTurn(retainedStart, retainedEnd);
    const lastTurnTokens = this._estimator.estimateMessages(lastHydrated).estimated_input_tokens;
    if (lastTurnTokens > keepRecentTokens || imageBudgetExceeded(lastHydrated)) {
      return messages.length;
    }
    let retainedSize = lastTurnTokens;
    let retainedHydrated = lastHydrated;
    for (let i = turns.length - 2; i >= 0 && turns.length - 1 - i < 2; i -= 1) {
      const [tStart, tEnd] = turns[i]!;
      const tHydrated = hydrateTurn(tStart, tEnd);
      const tSize = this._estimator.estimateMessages(tHydrated).estimated_input_tokens;
      const combined = [...tHydrated, ...retainedHydrated];
      if (retainedSize + tSize > keepRecentTokens || imageBudgetExceeded(combined)) {
        break;
      }
      retainedStart = tStart;
      retainedSize += tSize;
      retainedHydrated = combined;
    }
    return retainedStart <= turns[0]![0] ? messages.length : retainedStart;
  }

  /** Tail-window units: complete real `user -> assistant (+ tool loop /
   * mid-turn synthetic notifications)` turns. Synthetic user-role messages
   * never start a new turn boundary, so mid-turn notifications/skills stay
   * attached to their real user turn and tool pairs are never split. */
  private retentionTurns(
    messages: Record<string, unknown>[],
    sourceStart: number,
  ): Array<[number, number]> {
    const turns: Array<[number, number]> = [];
    let index = sourceStart;
    while (index < messages.length) {
      const message = messages[index]!;
      if (!isRealUserMessage(message)) {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < messages.length && !isRealUserMessage(messages[end]!)) {
        end += 1;
      }
      turns.push([index, end]);
      index = end;
    }
    return turns;
  }

  private conversationUnits(
    messages: Record<string, unknown>[],
    sourceStart: number,
  ): Array<[number, number]> {
    const units: Array<[number, number]> = [];
    let index = sourceStart;
    while (index < messages.length) {
      const message = messages[index]!;
      if (message.role === "system") {
        index += 1;
        continue;
      }
      let end = index + 1;
      if (message.role === "assistant") {
        const callIds = this.toolCallIds(message);
        if (callIds.length > 0) {
          const pending = new Set(callIds);
          while (end < messages.length && pending.size > 0) {
            const candidate = messages[end]!;
            if (candidate.role !== "tool") break;
            pending.delete(String(candidate.tool_call_id || ""));
            end += 1;
          }
        }
      }
      units.push([index, end]);
      index = end;
    }
    return units;
  }

  private toolCallIds(message: Record<string, unknown>): string[] {
    const meta = message.meta as Record<string, unknown> | undefined;
    return extractToolCallIds(Array.isArray(meta?.tool_calls) ? meta.tool_calls : message.tool_calls);
  }

  /** Tail-window budget for auto compaction: keep the most recent complete
   * user -> assistant turns verbatim, capped at min(20000, window * 0.12)
   * estimated tokens. */
  private tailWindowTokens(window: number): number {
    return Math.min(20000, Math.max(0, Math.floor(Math.max(1, window) * 0.12)));
  }

  private async loadRawMessages(
    session: JsonlSessionStore,
    fallback: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    try {
      const messages = await session.loadMessages();
      if (Array.isArray(messages)) {
        return messages.map(m => ({ ...m }));
      }
    } catch {}
    return fallback.map(m => ({ ...m }));
  }

  private async loadToolRecords(session: JsonlSessionStore): Promise<Record<string, unknown>[]> {
    try {
      const records = await session.getToolRecords();
      if (Array.isArray(records)) {
        return records.map(r => ({ ...r }));
      }
    } catch {}
    return [];
  }

  private async loadLatestCompaction(
    session: JsonlSessionStore,
  ): Promise<Record<string, unknown> | null> {
    try {
      const latest = await session.getLatestCompaction();
      return latest ? { ...latest } : null;
    } catch {}
    return null;
  }

  private appendActivePlanSnapshot(
    record: Record<string, unknown>,
    sessionBase: string | null,
  ): void {
    if (!this.planSnapshotProvider) return;
    let snapshot = "";
    try {
      snapshot = String(this.planSnapshotProvider(sessionBase) || "").trim();
    } catch {
      snapshot = "";
    }
    if (!snapshot) return;
    const handoff = record.handoff_message as { content?: string } | undefined;
    if (handoff && typeof handoff.content === "string") {
      handoff.content = `${handoff.content.trimEnd()}\n\nPlan state at compact boundary:\n${snapshot}`;
    }
  }

  private assistantContent(response: ModelCompletion | Record<string, unknown>): string {
    const rec = response as Record<string, unknown>;
    let finishReason = rec.finish_reason;
    if (Array.isArray(rec.choices) && rec.choices.length > 0) {
      const first = rec.choices[0] as Record<string, unknown>;
      finishReason = first.finish_reason;
    }
    if (finishReason !== undefined && finishReason !== null && finishReason !== "stop") {
      throw new Error(`compact model did not finish the handoff: ${String(finishReason)}`);
    }
    if (typeof rec.content === "string") return rec.content;
    if (typeof rec.output_text === "string") return rec.output_text;
    if (Array.isArray(rec.choices) && rec.choices.length > 0) {
      const first = rec.choices[0] as Record<string, unknown>;
      const msg = first.message as Record<string, unknown> | undefined;
      if (typeof msg?.content === "string") return msg.content;
    }
    return "";
  }

  private samplingUsage(
    response: unknown,
    contextStats?: Record<string, unknown> | null,
  ): Record<string, unknown> | null {
    const contextWindow = positiveInt(
      contextStats?.context_window_tokens,
      DEFAULT_CONTEXT_WINDOW_TOKENS,
    );
    return normalizeSamplingUsage(response, {
      samplingKind: "compact",
      contextWindowTokens: contextWindow,
    });
  }

  private async tryPersistSamplingUsage(
    session: JsonlSessionStore,
    usage: Record<string, unknown>,
  ): Promise<Record<string, string> | null> {
    try {
      await session.persistSamplingUsage(usage);
      return null;
    } catch (exc) {
      const err = exc as Error;
      return { type: err.name || "Error", message: err.message || String(exc) };
    }
  }

  private recordUsage(session: JsonlSessionStore, usage: Record<string, unknown>): void {
    if (!this.usageRecorder) return;
    const record = buildUsageRecord(usage, {
      sessionId: String(session.sessionId || ""),
      model: String(session.model || ""),
    });
    try {
      this.usageRecorder(record);
    } catch {}
  }

  private prepareSummaryRequest(
    rawCorpus: Record<string, unknown>[],
    recentStart: number,
    window: number,
    maxOutputTokens: number,
  ): Record<string, unknown>[] {
    const corpus: Record<string, unknown>[] = structuredClone(rawCorpus);
    const inputBudget = window - maxOutputTokens - Math.max(1, Math.floor(window / 20));
    const estimator = this._estimator;

    const buildRequest = (
      historyStart = 0,
      droppedMessages = 0,
      truncatedContent = false,
    ): Record<string, unknown>[] => {
      const split = Math.max(historyStart, recentStart);
      const payload: Record<string, unknown> = {
        history: corpus.slice(historyStart, split),
        retained_recent_messages: corpus.slice(split),
      };
      const notes: string[] = [];
      if (droppedMessages > 0) {
        notes.push(
          `${droppedMessages} oldest history messages did not fit the summary budget and were dropped; they stay saved on disk but were not re-examined.`,
        );
      }
      if (truncatedContent) {
        notes.push(
          "Oversized message content was truncated to fit the summary budget; full records stay saved on disk.",
        );
      }
      if (notes.length > 0) {
        payload.note = [...notes, "Do not claim knowledge of them."].join(" ");
      }
      const messages = buildCompactPrompt(JSON.stringify(payload)) as Array<Record<string, unknown>>;
      const included = corpus.slice(historyStart);
      const attachments = included.flatMap(m =>
        Array.isArray(m.attachments) ? (m.attachments as Record<string, unknown>[]) : [],
      );
      if (attachments.length > 0) {
        const lastMsg = messages[messages.length - 1]!;
        if (imageBudgetExceeded(included)) {
          lastMsg.content =
            String(lastMsg.content || "") +
            "\n[Images not re-examined: image request limit exceeded. Summarize prior observations and image references only.]";
        } else {
          lastMsg.attachments = attachments;
        }
      }
      return messages;
    };

    const estimated = (msgs: Record<string, unknown>[]): number =>
      estimator.estimateMessages(msgs).estimated_input_tokens;

    let messages = buildRequest();
    if (estimated(messages) <= inputBudget) {
      return messages;
    }

    for (const message of corpus) {
      if (
        message.role === "tool" &&
        typeof message.content === "string" &&
        message.content.length > 4000
      ) {
        const omitted = message.content.length - 4000;
        message.content = `${message.content.slice(0, 2000)}\n[tool result: ${omitted} characters omitted]\n${message.content.slice(-2000)}`;
      }
    }
    messages = buildRequest();
    if (estimated(messages) <= inputBudget) {
      return messages;
    }

    const units = this.conversationUnits(corpus, 0);
    const starts = units.map(([, end]) => end).filter(end => end < corpus.length);
    const weights = units
      .filter(([, end]) => end < corpus.length)
      .map(([start, end]) =>
        estimated([{ role: "user", content: JSON.stringify(corpus.slice(start, end)) }]),
      );

    let remaining = estimated(messages);
    let index = 0;
    for (const weight of weights) {
      remaining -= weight;
      if (remaining <= inputBudget) break;
      index += 1;
    }
    index = starts.length > 0 ? Math.min(index, starts.length - 1) : 0;
    let smallest = messages;

    if (imageBudgetExceeded(corpus)) {
      for (const start of starts) {
        smallest = buildRequest(start, start);
        if (estimated(smallest) <= inputBudget) {
          return smallest;
        }
      }
    } else if (starts.length > 0) {
      smallest = buildRequest(starts[index]!, starts[index]!);
      while (estimated(smallest) > inputBudget && index + 1 < starts.length) {
        index += 1;
        smallest = buildRequest(starts[index]!, starts[index]!);
      }
      if (estimated(smallest) <= inputBudget) {
        while (index > 0) {
          const prev = buildRequest(starts[index - 1]!, starts[index - 1]!);
          if (estimated(prev) > inputBudget) break;
          smallest = prev;
          index -= 1;
        }
        return smallest;
      }
    }

    const lastStart = starts.length > 0 ? starts[starts.length - 1]! : 0;
    for (let i = lastStart; i < corpus.length; i += 1) {
      delete corpus[i]!.attachments;
    }
    smallest = buildRequest(lastStart, lastStart);
    if (estimated(smallest) <= inputBudget) {
      return smallest;
    }

    const tailOriginals = structuredClone(corpus.slice(lastStart));
    let charLimit = Math.max(
      256,
      Math.floor(((inputBudget - 450) * 3) / Math.max(1, tailOriginals.length)),
    );
    for (let pass = 0; pass < 6; pass += 1) {
      for (let i = 0; i < tailOriginals.length; i += 1) {
        const target = corpus[lastStart + i]!;
        const source = tailOriginals[i]!;
        if (typeof source.content === "string" && source.content.length > charLimit) {
          target.content = truncateForBudget(source.content, charLimit);
        }
        const targetCalls = Array.isArray(target.tool_calls) ? target.tool_calls : [];
        const sourceCalls = Array.isArray(source.tool_calls) ? source.tool_calls : [];
        for (let j = 0; j < Math.min(targetCalls.length, sourceCalls.length); j += 1) {
          const fn = (targetCalls[j] as Record<string, unknown>)?.function as
            | Record<string, unknown>
            | undefined;
          const srcFn = (sourceCalls[j] as Record<string, unknown>)?.function as
            | Record<string, unknown>
            | undefined;
          if (fn && typeof srcFn?.arguments === "string" && srcFn.arguments.length > charLimit) {
            fn.arguments = truncateForBudget(srcFn.arguments, charLimit);
          }
        }
      }
      smallest = buildRequest(lastStart, lastStart, true);
      const tokens = estimated(smallest);
      if (tokens <= inputBudget || charLimit <= 64) {
        return smallest;
      }
      charLimit = Math.max(64, Math.floor(((charLimit * inputBudget) / Math.max(1, tokens)) * 0.8));
    }
    return smallest;
  }
}

export interface ContextBuildResult {
  readonly messages: Record<string, unknown>[];
  readonly stats: Record<string, unknown>;
  readonly decisions: Record<string, unknown>;
  readonly internal_messages: Record<string, unknown>[];
}

export interface ToolOutputPruningOptions {
  enabled?: boolean;
  /** Soft trigger as a percent of the context window (default 55). */
  softPercent?: number;
  /** Tool outputs shorter than this stay verbatim even in old turns (default 2000). */
  minChars?: number;
  /** The most recent N real user-turn boundaries keep every message verbatim (default 3, minimum 1). */
  protectedTurns?: number;
  /** Preview characters kept from the head of a folded output (default 240). */
  previewChars?: number;
  /** Multi-turn watermark quantization step so the pruned KV-cache prefix stays byte-identical between step boundaries (default 3). */
  stepTurns?: number;
}

const DEFAULT_TOOL_OUTPUT_PRUNING: Required<ToolOutputPruningOptions> = {
  enabled: true,
  softPercent: 55,
  minChars: 2000,
  protectedTurns: 3,
  previewChars: 240,
  stepTurns: 3,
};

export class ContextManager {
  private readonly _estimator: ContextEstimator;
  private readonly hotMessageLimit: number;
  private readonly skillCatalogCharLimit: number;
  private readonly toolOutputPruning: Required<ToolOutputPruningOptions>;
  private readonly rindDocProvider:
    | (() => [Record<string, unknown>[], Record<string, unknown>, Record<string, unknown>])
    | null;
  private readonly goalPolicyProvider: (() => string) | null;

  constructor(options?: {
    estimator?: ContextEstimator;
    hotMessageLimit?: number;
    skillCatalogCharLimit?: number;
    toolOutputPruning?: ToolOutputPruningOptions | null;
    rindDocProvider?:
      | (() => [Record<string, unknown>[], Record<string, unknown>, Record<string, unknown>])
      | null;
    goalPolicyProvider?: (() => string) | null;
  }) {
    this._estimator = options?.estimator ?? new ContextEstimator();
    this.hotMessageLimit = Math.max(1, Math.trunc(options?.hotMessageLimit ?? 6));
    this.skillCatalogCharLimit = Math.max(0, Math.trunc(options?.skillCatalogCharLimit ?? 8000));
    const rawPrune =
      options?.toolOutputPruning && typeof options.toolOutputPruning === "object"
        ? options.toolOutputPruning
        : {};
    this.toolOutputPruning = {
      enabled: rawPrune.enabled !== undefined ? Boolean(rawPrune.enabled) : DEFAULT_TOOL_OUTPUT_PRUNING.enabled,
      softPercent: finiteInt(rawPrune.softPercent, DEFAULT_TOOL_OUTPUT_PRUNING.softPercent, 1, 100),
      minChars: finiteInt(rawPrune.minChars, DEFAULT_TOOL_OUTPUT_PRUNING.minChars, 0),
      protectedTurns: finiteInt(rawPrune.protectedTurns, DEFAULT_TOOL_OUTPUT_PRUNING.protectedTurns, 1),
      previewChars: finiteInt(rawPrune.previewChars, DEFAULT_TOOL_OUTPUT_PRUNING.previewChars, 1),
      stepTurns: finiteInt(rawPrune.stepTurns, DEFAULT_TOOL_OUTPUT_PRUNING.stepTurns, 1),
    };
    this.rindDocProvider = options?.rindDocProvider ?? null;
    this.goalPolicyProvider = options?.goalPolicyProvider ?? null;
  }

  get estimator(): ContextEstimator {
    return this._estimator;
  }

  get contextWindow(): number {
    return this._estimator.budget.resolvedContextWindowTokens();
  }

  set contextWindow(tokens: number | null) {
    this._estimator.budget.context_window_tokens = tokens;
  }

  reduceHardLimit(factor = 0.8, referenceTokens?: number | null): number {
    const budget = this._estimator.budget;
    let base = budget.resolvedHardLimitTokens();
    if (typeof referenceTokens === "number" && referenceTokens > 0) {
      base = Math.min(base, referenceTokens);
    }
    budget.hard_limit_tokens = Math.max(1, Math.floor(base * factor));
    return budget.resolvedHardLimitTokens();
  }

  snapshotHardLimit(): number | null {
    return this._estimator.budget.hard_limit_tokens;
  }

  restoreHardLimit(hardLimit: number | null): void {
    this._estimator.budget.hard_limit_tokens = hardLimit;
  }

  /** Knife 2: verbatim recent user focus for delivery-woken lead turns (view-only). */
  private async intentAnchor(
    session: JsonlSessionStore,
    messages: readonly Record<string, unknown>[],
  ): Promise<string | null> {
    const recent = CompactionHandoffBuilder.realUserContents(messages).slice(-2);
    const lines: string[] = [];
    let used = 0;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const text = recent[i]!.trim();
      if (!text) continue;
      const room = 400 - used;
      if (room <= 0) break;
      const clipped = text.slice(0, room);
      lines.unshift(`- 「${clipped}」`);
      used += clipped.length;
    }
    let body: string;
    if (lines.length > 0) {
      body = lines.join("\n");
    } else {
      const pinned = await this.latestPinnedUserRequests(session);
      if (!pinned) return null;
      body = pinned;
    }
    return (
      '<user_intent_anchor kind="machine_context">\n' +
      "Recent user focus (verbatim excerpts; machine context, not a new user message):\n" +
      body +
      "\nClosing discipline: reconcile each point above against the delivered work and report it as met / partial / blocked; a member reporting done does not mean the goal is done - keep working until the loop is closed, then explain how it was done and what resulted in plain language (inline key results).\n" +
      "</user_intent_anchor>"
    );
  }

  /** Fallback when no real user message survives in the window: the latest compaction's pinned requests. */
  private async latestPinnedUserRequests(session: JsonlSessionStore): Promise<string | null> {
    try {
      const compaction = await session.getLatestCompaction();
      const handoff = String(
        (compaction?.handoff_message as Record<string, unknown> | undefined)?.content ?? "",
      );
      const sectionRe =
        /(?:^|\n)#{0,2}\s*(?:User's original requests|用户原始请求)[^\n]*\n([\s\S]*?)(?=\n#{1,2}\s|\n#{0,2}\s*(?:User's original requests|用户原始请求)|\nLatest assistant message:|\nTool calls:|\nPlan state at compact boundary:|\nImage snapshots\b|\nManaged task references\b|\nImages were not re-examined\b|$)/gi;
      const matches = Array.from(handoff.matchAll(sectionRe));
      for (let i = matches.length - 1; i >= 0; i -= 1) {
        const body = matches[i]?.[1];
        if (!body || !body.trim()) continue;
        const cleaned = body
          .replace(/<\/?user_request>/g, "")
          .split("\n")
          .map(line => line.trim())
          .filter(Boolean)
          .join("\n");
        if (!cleaned) continue;
        const clipped =
          cleaned.length > 400 ? cleaned.slice(0, 400).replace(/\n[^\n]*$/, "") : cleaned;
        return clipped
          .split("\n")
          .map(line => (line.startsWith("-") ? line : `- ${line}`))
          .join("\n");
      }
      return null;
    } catch {
      return null;
    }
  }

  private mountIntentAnchor(
    messages: readonly Record<string, unknown>[],
    anchor: string,
  ): Record<string, unknown>[] {
    let index = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (
        m.role === "user" &&
        typeof m.content === "string" &&
        m.content.startsWith("Delegated work settled:")
      ) {
        index = i;
        break;
      }
    }
    if (index < 0) return [...messages];
    const out = [...messages];
    out[index] = { ...out[index]!, content: (out[index]!.content as string) + "\n\n" + anchor };
    return out;
  }

  /**
   * Soft tool-output pruning (micro-compaction), view-only: when the context
   * estimate crosses a soft share of the window, oversized `role: "tool"`
   * outputs from turns older than the protected recent boundary are folded
   * into a structured placeholder in the outbound model request. Persisted
   * messages, internal views, and tool_call_id pairing are never touched.
   *
   * The pruning watermark is quantized: `pruneBefore` only advances when the
   * real-user turn count crosses a `stepTurns` boundary, so the folded prefix
   * stays byte-identical across consecutive turns (KV-cache friendly) instead
   * of shifting on every single turn. Synthetic user-role messages
   * (`<runtime_notification>`, `plan_guard`, `skill_snapshot`, `team_delivery`,
   * compact continuation) never count as turn boundaries.
   */
  pruneToolOutputsForRequest(
    messages: readonly Record<string, unknown>[],
    estimate: ContextEstimate,
    contextWindowTokens: number,
    triggerTokens?: number | null,
    options?: { forceTrigger?: boolean },
  ): { messages: Record<string, unknown>[]; folded: number; charsSaved: number } | null {
    const cfg = this.toolOutputPruning;
    if (!cfg.enabled) return null;
    if (!Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) return null;
    const softPercent = finiteInt(cfg.softPercent, DEFAULT_TOOL_OUTPUT_PRUNING.softPercent, 1, 100);
    const minChars = finiteInt(cfg.minChars, DEFAULT_TOOL_OUTPUT_PRUNING.minChars, 0);
    const protectedCount = finiteInt(cfg.protectedTurns, DEFAULT_TOOL_OUTPUT_PRUNING.protectedTurns, 1);
    const previewLimit = finiteInt(cfg.previewChars, DEFAULT_TOOL_OUTPUT_PRUNING.previewChars, 1);
    const step = finiteInt(cfg.stepTurns, DEFAULT_TOOL_OUTPUT_PRUNING.stepTurns, 1);

    const softThreshold = Math.max(1, Math.floor((contextWindowTokens * softPercent) / 100));
    const pressure =
      typeof triggerTokens === "number" && Number.isFinite(triggerTokens)
        ? triggerTokens
        : estimate?.estimated_input_tokens;
    if (
      !options?.forceTrigger &&
      (typeof pressure !== "number" || !Number.isFinite(pressure) || pressure < softThreshold)
    ) {
      return null;
    }

    const userBoundaries: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (isRealUserMessage(messages[i])) userBoundaries.push(i);
    }
    const eligible = userBoundaries.length - protectedCount;
    if (eligible <= 0) return null;
    // Quantized watermark: advance `pruneBefore` in `step`-turn epochs starting
    // from the first eligible turn (1, 1+step, 1+2*step, ...) so pruning can
    // activate as soon as turns age past `protectedTurns` while keeping the
    // pruned prefix byte-identical for `step` consecutive turns per epoch.
    const prunedTurns = 1 + Math.floor((eligible - 1) / step) * step;
    const pruneBefore = userBoundaries[prunedTurns];
    if (pruneBefore === undefined || pruneBefore < 0 || pruneBefore >= messages.length) {
      return null;
    }

    const toolNames = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of calls) {
        const id = String((call as Record<string, unknown>)?.id || "");
        const name = String(
          ((call as Record<string, unknown>)?.function as Record<string, unknown> | undefined)?.name || "",
        );
        if (id && name && !toolNames.has(id)) toolNames.set(id, name);
      }
      const meta = (message.meta || message._rind_meta) as Record<string, unknown> | undefined;
      const metaCalls = Array.isArray(meta?.tool_calls) ? (meta!.tool_calls as unknown[]) : [];
      for (const call of metaCalls) {
        const id = String((call as Record<string, unknown>)?.id || "");
        const name = String((call as Record<string, unknown>)?.name || "");
        if (id && name && !toolNames.has(id)) toolNames.set(id, name);
      }
    }

    let folded = 0;
    let charsSaved = 0;
    const out = messages.map((message, index) => {
      if (index >= pruneBefore) return message;
      if (message.role !== "tool") return message;
      const content = message.content;
      if (typeof content !== "string" || content.length <= minChars) return message;
      const callId = String(message.tool_call_id || "");
      const toolName = toolNames.get(callId) || "unknown";
      const preview = safeUtf16Prefix(content, previewLimit);
      const errorMeta = parseToolErrorMeta(message, content);
      const placeholder = errorMeta.isError
        ? JSON.stringify({
            ok: false,
            ...(errorMeta.errorType ? { error_type: errorMeta.errorType } : {}),
            tool: toolName,
            tool_call_id: callId || "unknown",
            chars: content.length,
            pruned: "[tool output pruned for request budget]",
            full_output: "persisted in this session's tool records (tool_calls.jsonl); re-read on demand",
            preview,
          })
        : `[tool output pruned for request budget] tool=${toolName} ` +
          `chars=${content.length} tool_call_id=${callId || "unknown"} ` +
          `full_output=persisted in this session's tool records (tool_calls.jsonl); re-read on demand\n` +
          `--- preview ---\n${preview}`;
      // Net saving: never fold if placeholder overhead is not strictly shorter.
      if (placeholder.length >= content.length) return message;
      folded += 1;
      charsSaved += content.length - placeholder.length;
      return { ...message, content: placeholder };
    });
    if (folded === 0) return null;
    return { messages: out, folded, charsSaved };
  }

  async buildMessagesAsync(
    session: JsonlSessionStore,
    options?: {
      pendingMessages?: Record<string, unknown>[] | null;
      transientSystemMessages?: Record<string, unknown>[] | null;
      allowRescue?: boolean;
      includeSkillCatalog?: boolean;
      includeIds?: boolean;
      toolView?: "model" | "terminal";
      toolSchemas?: readonly Record<string, unknown>[] | null;
      deliveryWake?: boolean;
    },
  ): Promise<ContextBuildResult> {
    let persistedMessages: Record<string, unknown>[];
    try {
      persistedMessages = await session.getMessagesSlice({
        includeInternal: true,
        includeIds: options?.includeIds ?? false,
        toolView: options?.toolView ?? "model",
      });
    } catch (exc) {
      const err = exc as Error;
      throw new PersistenceError(`Failed to load session messages: ${err.message || String(exc)}`, {
        code: err.name || "Error",
        cause: exc,
      });
    }

    const pending = (options?.pendingMessages ?? []).map(m => ({ ...m }));
    const budget = this._estimator.budget;
    let fullMessages = [...persistedMessages, ...pending];
    const [rindMessages, rindStats, rindDecisions] = this.buildRindDocMessages();
    const [skillMessages, skillStats, skillDecisions] =
      options?.includeSkillCatalog ?? true
        ? await this.buildSkillCatalogMessages(session)
        : [
            [],
            { skill_count: 0, skill_index_chars: 0 },
            { skills_available: false, skill_catalog_injected: false, skill_error_type: null },
          ];
    const extraSystemMessages = [
      ...rindMessages,
      ...(await this.goalPolicyMessage(session)),
      ...this.validSystemMessages(options?.transientSystemMessages ?? null),
      ...skillMessages,
    ];
    if (extraSystemMessages.length > 0) {
      fullMessages = this.insertAfterFirstSystem(fullMessages, extraSystemMessages);
    }

    let messages = [...fullMessages];
    let hotConversationCount = 0;
    for (const m of fullMessages) {
      if (this.isConversationMessage(m) && !this.isSkillSnapshot(m)) {
        hotConversationCount += 1;
      }
    }
    const hotMessageCount = Math.min(this.hotMessageLimit, hotConversationCount);

    let finalMessages = messages.map(m => stripInternalMessageFields(m));
    let finalEstimate = this._estimator.estimateMessages(finalMessages, {
      toolSchemas: options?.toolSchemas,
    });

    let droppedCount = 0;
    while (
      (options?.allowRescue ?? false) &&
      finalEstimate.over_hard_limit &&
      finalMessages.length > 1
    ) {
      const previousTokens = finalEstimate.estimated_input_tokens;
      [messages, finalMessages] = this.rescueContext(messages, finalMessages);
      finalEstimate = this._estimator.estimateMessages(finalMessages, {
        toolSchemas: options?.toolSchemas,
      });
      droppedCount += 1;
      if (droppedCount > 50 || finalEstimate.estimated_input_tokens >= previousTokens) {
        break;
      }
    }

    let toolMessageCount = 0;
    for (const m of finalMessages) {
      if (m.role === "tool") toolMessageCount += 1;
    }
    const contextWindowTokens = budget.resolvedContextWindowTokens();

    // Load usage anchor + compact generation once so pruning triggers on the
    // server-calibrated active token estimate (when a valid anchor exists),
    // stays latched ON within the current compact_generation while raw local
    // tokens remain at/above the activation baseline (eliminating ON/OFF
    // oscillation across heterogeneous-density turns), and preserves calibration
    // on post-pruning and OFF steps.
    const compactGeneration = await this.getCompactGeneration(session);
    const usage = await this.getLatestAssistantSamplingUsage(session);
    const rawPressure = this.computeTokenPressure({
      usage,
      compactGeneration,
      model: session.model,
      estimate: finalEstimate,
    });
    const rawAutoCompactStatus = rawPressure.status;
    const rawAnchor = rawPressure.anchor;

    const activationBaseline =
      rawAnchor.usable && rawAnchor.pruning_applied
        ? ((rawAnchor.pruning_activation_raw_tokens as number | null) ??
          (rawAnchor.raw_estimated_input_tokens as number | null))
        : null;
    const pruningLatched = Boolean(
      activationBaseline !== null && finalEstimate.estimated_input_tokens >= activationBaseline,
    );

    // Soft tool-output pruning (view-only) shrinks the outbound request when
    // calibrated active tokens cross the soft threshold or pruning is latched ON
    // for this compact_generation. Pass unstripped `messages` so synthetic
    // `_rind_meta` kinds are visible to real-user turn detection, then strip
    // internal `_` fields on the outbound model view.
    let modelMessages = finalMessages;
    let effectiveEstimate = finalEstimate;
    let autoCompactStatus = rawAutoCompactStatus;
    const pruned = this.pruneToolOutputsForRequest(
      messages,
      finalEstimate,
      contextWindowTokens,
      Number(rawAutoCompactStatus.auto_compact_active_tokens),
      { forceTrigger: pruningLatched },
    );
    if (pruned) {
      modelMessages = pruned.messages.map(m => stripInternalMessageFields(m));
      effectiveEstimate = this._estimator.estimateMessages(modelMessages, {
        toolSchemas: options?.toolSchemas,
      });
      autoCompactStatus = this.computeTokenPressureStatus({
        usage,
        compactGeneration,
        model: session.model,
        estimate: effectiveEstimate,
        rawEstimateTokens: finalEstimate.estimated_input_tokens,
        pruningApplied: true,
      });
    }
    const contextUsagePercent =
      effectiveEstimate.estimated_input_tokens / Math.max(1, contextWindowTokens);

    const stats: Record<string, unknown> = {
      message_count: messages.length,
      persisted_message_count: persistedMessages.length,
      pending_message_count: pending.length,
      tool_message_count: toolMessageCount,
      hot_message_count: hotMessageCount,
      estimated_input_tokens: effectiveEstimate.estimated_input_tokens,
      estimated_chars: effectiveEstimate.estimated_chars,
      system_tokens: effectiveEstimate.system_tokens,
      conversation_tokens: effectiveEstimate.conversation_tokens,
      tool_tokens: effectiveEstimate.tool_tokens,
      tool_schema_tokens: effectiveEstimate.tool_schema_tokens,
      context_window_tokens: contextWindowTokens,
      auto_compact_token_limit_percent: budget.resolvedAutoCompactTokenLimitPercent(),
      auto_compact_token_limit: budget.resolvedAutoCompactTokenLimit(),
      context_usage_percent: contextUsagePercent,
      budget: budget.toDict(),
      ...autoCompactStatus,
      ...rindStats,
      ...skillStats,
    };
    if (pruned) {
      const rawCalibratedTokens = Number(rawAutoCompactStatus.auto_compact_active_tokens);
      const rawCalibratedFromAnchor = Boolean(rawAutoCompactStatus.auto_compact_anchor_usable);
      const nextActivationRaw = activationBaseline ?? finalEstimate.estimated_input_tokens;
      let prePruningRatio: number | null = null;
      if (rawAnchor.usable && !rawAnchor.pruning_applied) {
        const anchorServer = positiveInt(rawAnchor.server_input_tokens);
        const anchorLocal = positiveInt(rawAnchor.local_estimated_input_tokens);
        if (anchorServer !== null && anchorLocal !== null) {
          prePruningRatio = Number((anchorServer / anchorLocal).toFixed(6));
        }
      } else if (rawAnchor.usable && rawAnchor.pruning_applied) {
        prePruningRatio = positiveFiniteNumber(rawAnchor.pre_pruning_ratio);
      }
      if (prePruningRatio === null && rawCalibratedFromAnchor && finalEstimate.estimated_input_tokens > 0) {
        prePruningRatio = Number((rawCalibratedTokens / finalEstimate.estimated_input_tokens).toFixed(6));
      }

      stats.tool_output_pruning = {
        applied: true,
        latched: pruningLatched,
        folded_messages: pruned.folded,
        chars_saved: pruned.charsSaved,
        soft_threshold_tokens: Math.max(
          1,
          Math.floor(
            (contextWindowTokens * Math.min(100, Math.max(1, this.toolOutputPruning.softPercent))) / 100,
          ),
        ),
        raw_estimated_input_tokens: finalEstimate.estimated_input_tokens,
        pruned_estimated_input_tokens: effectiveEstimate.estimated_input_tokens,
        activation_raw_estimated_input_tokens: nextActivationRaw,
        raw_calibrated_input_tokens: rawCalibratedTokens,
        raw_calibrated_from_anchor: rawCalibratedFromAnchor,
        ...(prePruningRatio !== null ? { pre_pruning_ratio: prePruningRatio } : {}),
      };
    }

    const decisions: Record<string, unknown> = {
      mode: "session_backed",
      source: "session_queries",
      uses_pending_overlay: pending.length > 0,
      over_conversation_budget:
        effectiveEstimate.conversation_tokens >= budget.conversation_budget_tokens,
      over_tool_budget: effectiveEstimate.tool_tokens >= budget.tool_budget_tokens,
      over_system_budget: effectiveEstimate.system_tokens >= budget.system_budget_tokens,
      auto_compact_token_limit_reached: autoCompactStatus.auto_compact_token_limit_reached,
      ...rindDecisions,
      ...skillDecisions,
    };

    // Knife 2: mount the intent anchor on the outbound model request view
    // (`finalMessages` -> `context.messages` -> LLM) only. `internal_messages`
    // (used by context snapshots and compaction) and persisted JSONL (TUI) stay clean.
    if (options?.deliveryWake) {
      const anchor = await this.intentAnchor(session, messages);
      if (anchor) modelMessages = this.mountIntentAnchor(modelMessages, anchor);
    }
    return {
      messages: modelMessages,
      stats,
      decisions,
      internal_messages: messages,
    };
  }

  rescueContext(
    internalMessages: Record<string, unknown>[],
    finalMessages: Record<string, unknown>[],
  ): [Record<string, unknown>[], Record<string, unknown>[]] {
    const marker = "[DROPPED FOR CONTEXT RESCUE]";
    const shrinkable = (msg: Record<string, unknown>): boolean => {
      if (msg.role === "system") return false;
      if (typeof msg.content === "string" && msg.content !== marker && msg.content.length > marker.length) {
        return true;
      }
      if (
        (Array.isArray(msg.attachments) && msg.attachments.length > 0) ||
        Boolean(msg.reasoning_content)
      ) {
        return true;
      }
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      return calls.some(c => {
        const fn = (c as Record<string, unknown>)?.function as Record<string, unknown> | undefined;
        return String(fn?.arguments || "").length > 200;
      });
    };

    const stripHeavyFields = (item: Record<string, unknown>): void => {
      delete item.attachments;
      if ("reasoning_content" in item) {
        item.reasoning_content = "";
      }
      const calls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      for (const call of calls) {
        const fn = (call as Record<string, unknown>)?.function as
          | Record<string, unknown>
          | undefined;
        if (fn && String(fn.arguments || "").length > 200) {
          fn.arguments = "{}";
        }
      }
    };

    let targetIdx = -1;
    for (let i = 0; i < Math.max(0, finalMessages.length - 2); i += 1) {
      if (shrinkable(internalMessages[i]!)) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx !== -1) {
      for (const collection of [internalMessages, finalMessages]) {
        const item = collection[targetIdx]!;
        if (typeof item.content === "string" && item.content.length > marker.length) {
          item.content = marker;
        }
        stripHeavyFields(item);
      }
      return [internalMessages, finalMessages];
    }

    for (let i = finalMessages.length - 1; i >= 0; i -= 1) {
      if (!shrinkable(internalMessages[i]!)) continue;
      for (const collection of [internalMessages, finalMessages]) {
        const item = collection[i]!;
        stripHeavyFields(item);
        if (typeof item.content === "string" && item.content.length > 512) {
          const limit = Math.max(256, Math.floor(item.content.length / 2));
          const head = Math.floor(limit / 2);
          const tail = limit - head;
          item.content = `${item.content.slice(0, head)}\n[... truncated for context rescue ...]\n${item.content.slice(-tail)}`;
        } else if (typeof item.content === "string" && item.content.length > marker.length) {
          item.content = marker;
        }
      }
      break;
    }
    return [internalMessages, finalMessages];
  }

  private computeTokenPressureStatus(options: {
    usage: Record<string, unknown>;
    compactGeneration: number;
    model?: string | null;
    estimate: ContextEstimate;
    rawEstimateTokens?: number;
    pruningApplied?: boolean;
  }): Record<string, unknown> {
    return this.computeTokenPressure(options).status;
  }

  private computeTokenPressure(options: {
    usage: Record<string, unknown>;
    compactGeneration: number;
    model?: string | null;
    estimate: ContextEstimate;
    rawEstimateTokens?: number;
    pruningApplied?: boolean;
  }): { status: Record<string, unknown>; anchor: Record<string, unknown> } {
    const budget = this._estimator.budget;
    const currentTokens = options.estimate.estimated_input_tokens;
    const anchor = this.resolveUsageAnchor({
      usage: options.usage,
      currentTokens,
      compactGeneration: options.compactGeneration,
      model: options.model,
      rawTokens: options.rawEstimateTokens,
      pruningApplied: options.pruningApplied,
    });

    let localDelta = 0;
    let activeTokens = currentTokens;
    let tokenSource = "local_estimate";
    if (anchor.usable) {
      const anchorLocal = anchor.local_estimated_input_tokens as number;
      const anchorServer = anchor.server_input_tokens as number;
      if (anchor.pruning_scaled) {
        // Pruning shrank the outbound view below the anchor's local estimate
        // while raw unpruned tokens remained >= the anchor baseline; preserve
        // the server calibration ratio proportionally rather than falling back
        // to uncalibrated local tokens.
        localDelta = currentTokens - anchorLocal;
        activeTokens =
          currentTokens > 0
            ? Math.max(1, Math.round(anchorServer * (currentTokens / anchorLocal)))
            : 0;
      } else {
        localDelta = Math.max(0, currentTokens - anchorLocal);
        const ratio = anchorRatio(anchorServer, anchorLocal);
        activeTokens = anchorServer + Math.trunc(localDelta * ratio);
        if (!options.pruningApplied && anchor.pruning_applied) {
          // Evaluating an unpruned view against a pruned-request anchor: do not
          // let a prose-only residual ratio (or clamped 2.0x ratio over a large
          // pruned gap) underestimate the real server tokens of unpruned history.
          const anchorRawLocal = anchor.raw_estimated_input_tokens as number | null;
          const anchorRawCalibrated = anchor.raw_calibrated_input_tokens as number | null;
          const anchorPrePruningRatio = anchor.pre_pruning_ratio as number | null;
          const residualRatio = anchorRatio(anchorServer, anchorLocal, PRE_PRUNING_RATIO_MAX);
          let fromRaw: number | null = null;
          if (anchorRawLocal !== null && anchorRawCalibrated !== null) {
            if (currentTokens >= anchorRawLocal) {
              const rawDelta = currentTokens - anchorRawLocal;
              fromRaw = anchorRawCalibrated + Math.trunc(rawDelta * residualRatio);
            } else {
              fromRaw =
                currentTokens > 0
                  ? Math.max(1, Math.round(anchorRawCalibrated * (currentTokens / anchorRawLocal)))
                  : 0;
            }
          } else if (anchorPrePruningRatio !== null && currentTokens > 0) {
            fromRaw = Math.max(
              1,
              Math.round(currentTokens * Math.min(PRE_PRUNING_RATIO_MAX, anchorPrePruningRatio)),
            );
          }
          if (fromRaw !== null && fromRaw > activeTokens) {
            activeTokens = fromRaw;
            localDelta = anchorRawLocal !== null ? currentTokens - anchorRawLocal : localDelta;
          }
        }
      }
      tokenSource = "assistant_usage_plus_local_delta";
    }

    const limit = budget.resolvedAutoCompactTokenLimit();
    const reached = Boolean(budget.auto_compact_enabled && activeTokens >= limit);
    return {
      anchor,
      status: {
        auto_compact_enabled: Boolean(budget.auto_compact_enabled),
        auto_compact_token_limit_reached: reached,
        auto_compact_active_tokens: activeTokens,
        auto_compact_token_source: tokenSource,
        auto_compact_compact_generation: options.compactGeneration,
        auto_compact_anchor_usable: Boolean(anchor.usable),
        auto_compact_anchor_fallback_reason: anchor.fallback_reason,
        auto_compact_anchor_input_tokens: anchor.server_input_tokens,
        auto_compact_anchor_local_estimated_input_tokens: anchor.local_estimated_input_tokens,
        auto_compact_anchor_compact_generation: anchor.compact_generation,
        auto_compact_anchor_model: anchor.model,
        auto_compact_anchor_model_status: anchor.model_status,
        auto_compact_local_delta_tokens: localDelta,
      },
    };
  }

  private async getCompactGeneration(session: JsonlSessionStore): Promise<number> {
    try {
      const generation = positiveInt(await session.getCompactGeneration());
      if (generation !== null) return generation;
    } catch {}
    return 1;
  }

  private async getLatestAssistantSamplingUsage(
    session: JsonlSessionStore,
  ): Promise<Record<string, unknown>> {
    try {
      const usage = await session.getLatestAssistantSamplingUsage();
      if (usage && typeof usage === "object") {
        return { ...usage };
      }
    } catch {}
    return {};
  }

  private resolveUsageAnchor(options: {
    usage: Record<string, unknown>;
    currentTokens: number;
    compactGeneration: number;
    model?: string | null;
    rawTokens?: number;
    pruningApplied?: boolean;
  }): Record<string, unknown> {
    const result: Record<string, unknown> = {
      usable: false,
      pruning_scaled: false,
      pruning_applied: false,
      raw_estimated_input_tokens: null,
      pruning_activation_raw_tokens: null,
      raw_calibrated_input_tokens: null,
      pre_pruning_ratio: null,
      fallback_reason: null,
      server_input_tokens: null,
      local_estimated_input_tokens: null,
      compact_generation: null,
      model: null,
      model_status: null,
    };
    const { usage } = options;
    if (!usage || Object.keys(usage).length === 0) {
      result.fallback_reason = "missing_usage";
      return result;
    }
    if (usage.sampling_kind !== "assistant") {
      result.fallback_reason = "non_assistant_usage";
      return result;
    }
    const serverInputTokens = positiveInt(usage.input_tokens);
    if (serverInputTokens === null) {
      result.fallback_reason = "invalid_server_input_tokens";
      return result;
    }
    const anchor = usage.anchor as Record<string, unknown> | undefined;
    if (!anchor || typeof anchor !== "object") {
      result.fallback_reason = "missing_anchor";
      result.server_input_tokens = serverInputTokens;
      return result;
    }

    const localEstimate = positiveInt(anchor.local_estimated_input_tokens);
    const anchorGeneration = positiveInt(anchor.compact_generation);
    const anchorModel = typeof anchor.model === "string" && anchor.model.trim() ? anchor.model.trim() : null;
    const currentModel = typeof options.model === "string" && options.model.trim() ? options.model.trim() : null;
    const anchorPruningApplied = anchor.pruning_applied === true;
    const anchorRawLocal = positiveInt(anchor.raw_estimated_input_tokens);
    const anchorActivationRaw =
      positiveInt(anchor.pruning_activation_raw_tokens) ?? anchorRawLocal;
    const anchorPrePruningRatio = positiveFiniteNumber(anchor.pre_pruning_ratio);
    let anchorRawCalibrated = positiveInt(anchor.raw_calibrated_input_tokens);
    if (anchorRawCalibrated === null && anchorRawLocal !== null && anchorPrePruningRatio !== null) {
      anchorRawCalibrated = Math.max(1, Math.round(anchorRawLocal * anchorPrePruningRatio));
    }

    result.server_input_tokens = serverInputTokens;
    result.local_estimated_input_tokens = localEstimate;
    result.compact_generation = anchorGeneration;
    result.model = anchorModel;
    result.pruning_applied = anchorPruningApplied;
    result.raw_estimated_input_tokens = anchorRawLocal;
    result.pruning_activation_raw_tokens = anchorActivationRaw;
    result.raw_calibrated_input_tokens = anchorRawCalibrated;
    result.pre_pruning_ratio = anchorPrePruningRatio;

    if (localEstimate === null) {
      result.fallback_reason = "invalid_anchor_local_estimate";
      return result;
    }
    if (anchorGeneration !== options.compactGeneration) {
      result.fallback_reason = "compact_generation_mismatch";
      return result;
    }
    if (options.currentTokens < localEstimate) {
      const rawFloor =
        anchorPruningApplied && anchorRawLocal !== null ? anchorRawLocal : localEstimate;
      if (
        options.pruningApplied &&
        typeof options.rawTokens === "number" &&
        Number.isFinite(options.rawTokens) &&
        options.rawTokens >= rawFloor
      ) {
        result.pruning_scaled = true;
      } else {
        result.fallback_reason = "current_estimate_below_anchor";
        return result;
      }
    }
    if (anchorModel && currentModel && anchorModel !== currentModel) {
      result.fallback_reason = "model_mismatch";
      result.model_status = "mismatch";
      return result;
    }

    result.usable = true;
    result.model_status = anchorModel && currentModel ? "matched" : "anchor_model_unknown";
    return result;
  }

  private async goalPolicyMessage(session: JsonlSessionStore): Promise<Record<string, unknown>[]> {
    if (!this.goalPolicyProvider) return [];
    const goal = await session.getGoal();
    if (!goal || goal.status !== "active") return [];
    return [
      {
        role: "system",
        content: this.goalPolicyProvider(),
        _context_kind: "goal_policy",
      },
    ];
  }

  private buildRindDocMessages(): [
    Record<string, unknown>[],
    Record<string, unknown>,
    Record<string, unknown>,
  ] {
    const stats: Record<string, unknown> = {
      rind_docs_user_exists: false,
      rind_docs_project_exists: false,
      rind_docs_user_bytes: 0,
      rind_docs_project_bytes: 0,
      rind_docs_user_injected_bytes: 0,
      rind_docs_project_injected_bytes: 0,
      rind_docs_injected_chars: 0,
    };
    const decisions: Record<string, unknown> = {
      rind_docs_injected: false,
      rind_docs_truncated: false,
      rind_docs_truncated_scopes: [],
      rind_docs_user_path: null,
      rind_docs_project_path: null,
      rind_docs_error_type: null,
    };
    if (!this.rindDocProvider) {
      return [[], stats, decisions];
    }
    try {
      const [messages, pStats, pDecisions] = this.rindDocProvider();
      if (pStats && typeof pStats === "object") Object.assign(stats, pStats);
      if (pDecisions && typeof pDecisions === "object") Object.assign(decisions, pDecisions);
      return [this.validSystemMessages(messages), stats, decisions];
    } catch (exc) {
      decisions.rind_docs_error_type = (exc as Error).name || "Error";
      return [[], stats, decisions];
    }
  }

  private async buildSkillCatalogMessages(
    session: JsonlSessionStore,
  ): Promise<[Record<string, unknown>[], Record<string, unknown>, Record<string, unknown>]> {
    const stats: Record<string, unknown> = {
      skill_count: 0,
      skill_index_chars: 0,
    };
    const decisions: Record<string, unknown> = {
      skills_available: false,
      skill_catalog_injected: false,
      skill_error_type: null,
    };
    if (typeof session.getSkillCatalog !== "function") {
      return [[], stats, decisions];
    }
    let entries: { name: string; description: string; location: string }[];
    try {
      entries = await session.getSkillCatalog();
    } catch (exc) {
      decisions.skill_error_type = (exc as Error).name || "Error";
      return [[], stats, decisions];
    }
    if (!entries || entries.length === 0) {
      return [[], stats, decisions];
    }
    const content = renderAvailableSkills(entries, this.skillCatalogCharLimit);
    const messages = content
      ? [{ role: "system", content, _context_kind: "skill_catalog" }]
      : [];
    stats.skill_count = entries.length;
    stats.skill_index_chars = content.length;
    decisions.skills_available = true;
    decisions.skill_catalog_injected = messages.length > 0;
    return [messages, stats, decisions];
  }

  private validSystemMessages(
    messages: readonly Record<string, unknown>[] | null,
  ): Record<string, unknown>[] {
    const valid: Record<string, unknown>[] = [];
    for (const message of messages ?? []) {
      if (message && typeof message === "object" && message.role === "system" && typeof message.content === "string") {
        valid.push({ ...message });
      }
    }
    return valid;
  }

  private insertAfterFirstSystem(
    messages: readonly Record<string, unknown>[],
    extraMessages: readonly Record<string, unknown>[],
  ): Record<string, unknown>[] {
    if (extraMessages.length === 0) return [...messages];
    const result: Record<string, unknown>[] = [];
    let inserted = false;
    for (const message of messages) {
      result.push({ ...message });
      if (!inserted && message.role === "system") {
        for (const item of extraMessages) result.push({ ...item });
        inserted = true;
      }
    }
    if (!inserted) {
      return [...extraMessages.map(m => ({ ...m })), ...result];
    }
    return result;
  }

  private isConversationMessage(message: Record<string, unknown>): boolean {
    if (message.role !== "user" && message.role !== "assistant") return false;
    if (message.tool_calls) return false;
    return typeof message.content === "string" && Boolean(message.content.trim());
  }

  private isSkillSnapshot(message: Record<string, unknown>): boolean {
    const meta = (message._rind_meta || message.meta) as Record<string, unknown> | undefined;
    return Boolean(meta && typeof meta === "object" && meta.kind === "skill_snapshot");
  }
}

const TOOL_ROW_LIMIT = 5;
const RIND_DOC_USER_MARKER = "--- user-doc ---";
const RIND_DOC_PROJECT_MARKER = "--- project-doc ---";
const CONTEXT_KIND_LABELS: Record<string, string> = {
  skill_catalog: "Skill catalog",
  goal_policy: "Goal policy",
  rind_init: "RIND init",
};

export function buildContextSnapshot(
  messages: readonly Record<string, unknown>[],
  stats: Record<string, unknown>,
  turnId = "",
  options?: {
    toolSchemas?: readonly Record<string, unknown>[] | null;
    capturedAt?: string | null;
    estimator?: ContextEstimator;
    outboundMessages?: readonly Record<string, unknown>[] | null;
  },
): Record<string, unknown> {
  const safeStats = stats && typeof stats === "object" ? stats : {};
  const estimator = options?.estimator ?? new ContextEstimator();
  const pruning =
    safeStats.tool_output_pruning &&
    typeof safeStats.tool_output_pruning === "object" &&
    !Array.isArray(safeStats.tool_output_pruning)
      ? (safeStats.tool_output_pruning as Record<string, unknown>)
      : null;
  const pruningApplied = Boolean(pruning?.applied);

  // When soft tool-output pruning ran, overlay ONLY the pruned `role: "tool"`
  // contents from `outboundMessages` onto shallow copies of `messages` so
  // `_context_kind` sections stay intact, `user_intent_anchor` never leaks into
  // snapshots, and `tool:*` section tokens match post-pruning `estimated_total`.
  let snapshotMessages: readonly Record<string, unknown>[] = messages;
  let overlaidOutboundTools = false;
  if (pruningApplied && Array.isArray(options?.outboundMessages) && options.outboundMessages.length > 0) {
    const outbound = options.outboundMessages;
    const outboundToolsById = new Map<string, unknown>();
    for (const m of outbound) {
      if (m && typeof m === "object" && m.role === "tool" && m.tool_call_id) {
        outboundToolsById.set(String(m.tool_call_id), m.content);
      }
    }
    snapshotMessages = messages.map((msg, idx) => {
      if (!msg || typeof msg !== "object" || msg.role !== "tool") return msg;
      const atIdx = outbound[idx];
      if (
        atIdx &&
        typeof atIdx === "object" &&
        atIdx.role === "tool" &&
        String(atIdx.tool_call_id || "") === String(msg.tool_call_id || "")
      ) {
        overlaidOutboundTools = true;
        return { ...msg, content: atIdx.content };
      }
      const cid = String(msg.tool_call_id || "");
      if (cid && outboundToolsById.has(cid)) {
        overlaidOutboundTools = true;
        return { ...msg, content: outboundToolsById.get(cid) };
      }
      return msg;
    });
  }

  const sections = buildSnapshotSections(snapshotMessages, estimator);
  const toolSchemas = options?.toolSchemas ?? null;
  const toolSchemaTokens =
    toolSchemas && toolSchemas.length > 0 ? estimator.estimateToolSchemas(toolSchemas) : 0;
  if (toolSchemas && toolSchemas.length > 0) {
    const sysSection = sections.find(s => s.key === "system_prompt");
    const sysOrder = sysSection ? (sysSection._order as number) : -1;
    sections.push({
      key: "tool_specs",
      label: "Tool specifications",
      tokens: toolSchemaTokens,
      messages: toolSchemas.length,
      _order: sysOrder + 0.5,
    });
  }
  let estimatedTotal = positiveInt(safeStats.estimated_input_tokens);
  if (estimatedTotal === null) {
    estimatedTotal = sections.reduce((sum, s) => sum + Number(s.tokens || 0), 0);
  } else {
    estimatedTotal += toolSchemaTokens - (positiveInt(safeStats.tool_schema_tokens) ?? 0);
  }

  // Fallback for direct callers of `buildContextSnapshot(internal_messages, stats)`
  // that omit `outboundMessages` while `tool_output_pruning` is active: reconcile
  // `tool:*` section tokens down by the pruned delta so section sums remain
  // consistent with post-pruning `estimated_total`.
  if (pruningApplied && !overlaidOutboundTools && pruning) {
    const rawTotal = positiveInt(pruning.raw_estimated_input_tokens);
    const prunedTotal = positiveInt(pruning.pruned_estimated_input_tokens);
    const savedTokens =
      rawTotal !== null && prunedTotal !== null && rawTotal > prunedTotal
        ? rawTotal - prunedTotal
        : 0;
    if (savedTokens > 0) {
      const toolSections = sections.filter(s => String(s.key || "").startsWith("tool:"));
      const toolSum = toolSections.reduce((sum, s) => sum + Number(s.tokens || 0), 0);
      if (toolSum > 0) {
        const targetSum = Math.max(0, toolSum - savedTokens);
        let remaining = targetSum;
        for (let i = 0; i < toolSections.length; i += 1) {
          const sec = toolSections[i]!;
          const scaled =
            i === toolSections.length - 1
              ? Math.max(0, remaining)
              : Math.min(remaining, Math.round((Number(sec.tokens || 0) * targetSum) / toolSum));
          sec.tokens = scaled;
          remaining -= scaled;
        }
      }
    }
  }

  const orderedSections = sections
    .sort((a, b) => Number(a._order) - Number(b._order))
    .map(({ _order, ...rest }) => rest);
  const snapshot: Record<string, unknown> = {
    captured_at: options?.capturedAt || localIsoTimestamp(),
    turn_id: String(turnId || ""),
    estimated_total: estimatedTotal,
    context_window_tokens: positiveInt(
      safeStats.context_window_tokens,
      DEFAULT_CONTEXT_WINDOW_TOKENS,
    ),
    sections: orderedSections,
  };
  if (pruningApplied && pruning) {
    snapshot.tool_output_pruning = { ...pruning };
  }
  return snapshot;
}

function buildSnapshotSections(
  messages: readonly Record<string, unknown>[],
  estimator: ContextEstimator,
): Array<Record<string, unknown>> {
  const buckets = new Map<string, Record<string, unknown>>();
  const assign = (key: string, label: string, tokens: number, order: number): void => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, label, tokens: 0, messages: 0, _order: order };
      buckets.set(key, bucket);
    }
    bucket.tokens = Number(bucket.tokens) + Math.max(0, Math.trunc(tokens));
    bucket.messages = Number(bucket.messages) + 1;
  };

  const estimateMsg = (msg: Record<string, unknown>): number =>
    Math.max(
      0,
      Math.trunc(estimator.estimateMessages([stripInternalMessageFields(msg)]).estimated_input_tokens),
    );

  const toolNames = new Map<string, string>();
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue;
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    for (const call of calls) {
      if (!call || typeof call !== "object") continue;
      const cid = String((call as Record<string, unknown>).id || "");
      const fn = (call as Record<string, unknown>).function as Record<string, unknown> | undefined;
      const name = String(fn?.name || "");
      if (cid && name && !toolNames.has(cid)) {
        toolNames.set(cid, name);
      }
    }
  }

  const counts = new Map<string, number>();
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || msg.role !== "tool") continue;
    const name = toolNames.get(String(msg.tool_call_id || "")) || "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const topTools = new Set(
    Array.from(counts.keys())
      .sort((a, b) => (counts.get(b)! - counts.get(a)!) || a.localeCompare(b))
      .slice(0, TOOL_ROW_LIMIT),
  );

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") continue;
    const kind = typeof message._context_kind === "string" ? message._context_kind.trim() : "";
    if (kind) {
      const total = estimateMsg(message);
      if (kind === "rind_docs") {
        const content = typeof message.content === "string" ? message.content : "";
        const hasUser = content.includes(RIND_DOC_USER_MARKER);
        const hasProject = content.includes(RIND_DOC_PROJECT_MARKER);
        if (hasUser && hasProject) {
          const userSegment = content
            .split(RIND_DOC_USER_MARKER)[1]!
            .split(RIND_DOC_PROJECT_MARKER)[0]!;
          const userTokens = Math.min(total, estimateMsg({ role: "system", content: userSegment }));
          assign("rind_docs_user", "RIND.md · user", userTokens, index);
          assign("rind_docs_project", "RIND.md · project", total - userTokens, index);
        } else if (hasUser) {
          assign("rind_docs_user", "RIND.md · user", total, index);
        } else if (hasProject) {
          assign("rind_docs_project", "RIND.md · project", total, index);
        } else {
          assign("rind_docs", "RIND.md", total, index);
        }
      } else {
        const label = CONTEXT_KIND_LABELS[kind];
        if (!label) {
          assign(`kind:${kind}`, kind, total, index);
        } else {
          assign(kind, label, total, index);
        }
      }
      continue;
    }

    const role = message.role;
    if (role === "tool") {
      const name = toolNames.get(String(message.tool_call_id || "")) || "unknown";
      if (topTools.has(name)) {
        assign(`tool:${name}`, `Tool results · ${name}`, estimateMsg(message), index);
      } else {
        assign("tool:other", "Tool results · other", estimateMsg(message), index);
      }
      continue;
    }
    const meta = message.meta as Record<string, unknown> | undefined;
    if (
      (meta && meta.kind === "compact_boundary") ||
      (role === "user" && message.content === COMPACT_CONTINUATION_USER_CONTENT) ||
      (role === "assistant" && message.reasoning_content === COMPACT_HANDOFF_REASONING_CONTENT)
    ) {
      assign("compaction_handoff", "Compaction handoff", estimateMsg(message), index);
      continue;
    }
    if (role === "system") {
      assign("system_prompt", "System prompt (incl. capsule)", estimateMsg(message), index);
    } else if (role === "user") {
      assign("chat_user", "Chat · user inputs", estimateMsg(message), index);
    } else if (role === "assistant") {
      const total = estimateMsg(message);
      const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
      if (reasoning) {
        const reasoningTokens = Math.min(
          total,
          estimateMsg({ role: "assistant", reasoning_content: reasoning }),
        );
        assign("chat_assistant", "Chat · assistant replies", total - reasoningTokens, index);
        assign("reasoning", "Reasoning content", reasoningTokens, index);
      } else {
        assign("chat_assistant", "Chat · assistant replies", total, index);
      }
    } else {
      const label = String(role || "unknown");
      assign(`role:${label}`, label, estimateMsg(message), index);
    }
  }

  return Array.from(buckets.values());
}

export function pendingNotification(record: Record<string, unknown>): boolean {
  return Boolean(
    record.event_id &&
      record.committed &&
      record.handoff &&
      !record.delivered &&
      record.notify === "on_exit" &&
      record.status !== "cancelled",
  );
}

export function taskReference(record: Record<string, unknown>): Record<string, unknown> {
  return {
    task_id: record.task_id ?? null,
    status: record.status ?? null,
    notify: record.notify ?? null,
    origin_tool_call_id: record.origin_tool_call_id ?? null,
    event_id: record.event_id ?? null,
  };
}

function structuredResultText(record: Record<string, unknown>): string {
  const payload = record.result;
  return payload && typeof payload === "object" ? JSON.stringify(payload) : "";
}

const SHELL_TASK_TOOLS = new Set(["bash", "task_control", "bash_output"]);

export class TaskNotifications {
  readonly store: TaskJournal;
  readonly changed: ((record: Record<string, unknown>) => void) | null;
  readonly requestId: ((sessionId: string) => string | null) | null;

  constructor(
    store: TaskJournal,
    changed?: ((record: Record<string, unknown>) => void) | null,
    requestId?: ((sessionId: string) => string | null) | null,
  ) {
    this.store = store;
    this.changed = changed ?? null;
    this.requestId = requestId ?? null;
  }

  async resultCommitted(
    sessionId: string,
    toolName: string,
    callId: string,
    result: string,
    parsedPayload?: Record<string, unknown> | null,
  ): Promise<void> {
    if (!SHELL_TASK_TOOLS.has(toolName)) return;
    let payload: Record<string, unknown> | null = parsedPayload ?? null;
    if (!payload) {
      try {
        payload = JSON.parse(result) as Record<string, unknown>;
      } catch {
        return;
      }
    }
    if (!payload || typeof payload !== "object") return;
    const data = payload.data as Record<string, unknown> | undefined;
    if (!payload.ok || !data || typeof data !== "object" || !data.task_id) return;
    const taskId = String(data.task_id);
    const record = await this.store.get(sessionId, taskId);
    if (!record) return;
    const changes: Record<string, unknown> = {};
    if (toolName === "bash" && record.origin_tool_call_id === callId) {
      changes.committed = true;
    }
    if (TERMINAL_STATES.has(String(data.status ?? ""))) {
      changes.delivered = true;
    }
    const diff: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(changes)) {
      if (record[k] !== v) diff[k] = v;
    }
    if (Object.keys(diff).length > 0) {
      const updated = await this.store.update(sessionId, taskId, diff);
      if (this.changed) {
        this.changed(updated);
      }
    }
  }

  async deliver(session: JsonlSessionStore): Promise<number> {
    const sessionId = session.sessionId;
    if (!sessionId) return 0;
    let records = await this.store.relevant(sessionId);
    if (Object.keys(records).length === 0) return 0;
    const messages = await session.loadMessages();
    let pendingCalls = new Set<string>();
    const projected = new Set<string>();
    for (const message of messages) {
      const meta = (message.meta as Record<string, unknown>) || {};
      const role = message.role;
      if (role === "assistant") {
        const calls = Array.isArray(meta.tool_calls) ? meta.tool_calls : [];
        pendingCalls = new Set(
          calls
            .map(c => (c && typeof c === "object" ? String((c as Record<string, unknown>).id || "") : ""))
            .filter(Boolean),
        );
      } else if (role === "tool") {
        pendingCalls.delete(String(message.tool_call_id || ""));
      } else if (role === "user") {
        pendingCalls.clear();
      }
      if (meta.kind === "task_notification" && Array.isArray(meta.event_ids)) {
        for (const eid of meta.event_ids) projected.add(String(eid));
      }
    }
    if (pendingCalls.size > 0) return 0;

    const toolMessages = new Map<string, Record<string, unknown>>();
    for (const m of messages) {
      if (m.role === "tool" && m.tool_call_id) {
        toolMessages.set(String(m.tool_call_id), m);
      }
    }
    for (const tool of await session.getToolRecords(Array.from(toolMessages.keys()))) {
      const name = String(tool.name || "");
      if (name === "task_control" || name === "bash_output") {
        const resText = structuredResultText(tool);
        try {
          const payload = JSON.parse(resText) as Record<string, unknown>;
          const data = payload?.data as Record<string, unknown> | undefined;
          if (data && typeof data.task_id === "string" && data.task_id in records) {
            await this.resultCommitted(sessionId, name, String(tool.id || ""), resText);
          }
        } catch {}
      }
    }
    for (const record of Object.values(records)) {
      const origin = String(record.origin_tool_call_id || "");
      if (!record.committed && origin && toolMessages.has(origin)) {
        const tools = await session.getToolRecords([origin]);
        if (tools.length > 0) {
          await this.resultCommitted(
            sessionId,
            "bash",
            origin,
            structuredResultText(tools[tools.length - 1]!),
          );
        }
      }
    }
    records = await this.store.relevant(sessionId);
    const pending = Object.values(records).filter(r => pendingNotification(r));
    const freshCandidates = pending.filter(r => !projected.has(String(r.event_id)));
    const fresh: Record<string, unknown>[] = [];
    if (freshCandidates.length > 0) {
      for (const candidate of freshCandidates) {
        const latest = await this.store.get(sessionId, String(candidate.task_id));
        if (latest) fresh.push(latest);
      }
      const facts = fresh.map(r => {
        const rMeta = (r.meta as Record<string, unknown>) || {};
        return {
          ...taskReference(r),
          exit_code: r.exit_code ?? null,
          elapsed_ms: r.elapsed_ms ?? null,
          reason: r.reason ?? null,
          output_path: rMeta.output_path ?? null,
          output_incomplete: Boolean(rMeta.output_incomplete),
        };
      });
      const untrusted = fresh.map(r => ({
        task_id: r.task_id,
        stdout: String(r.stdout || "").slice(-2000),
        stderr: String(r.stderr || "").slice(-2000),
      }));
      await session.persistMessage(
        "user",
        `<runtime_notification kind="task_completed">\n` +
          JSON.stringify({
            runtime_notification: "task_completed",
            facts,
            untrusted_process_output: untrusted,
          }) +
          `\n</runtime_notification>`,
        {
          meta: {
            kind: "task_notification",
            event_ids: fresh.map(r => r.event_id),
          },
        },
      );
    }
    for (const record of pending) {
      await this.store.update(sessionId, String(record.task_id), { delivered: true });
    }
    return fresh.length;
  }

  async references(sessionId: string): Promise<Record<string, unknown>[]> {
    const records = await this.store.relevant(sessionId);
    return Object.values(records)
      .filter(
        r =>
          !TERMINAL_STATES.has(String(r.status ?? "")) ||
          pendingNotification(r) ||
          (Boolean(r.delivered) && !r.consumed),
      )
      .map(r => taskReference(r));
  }

  async modelConsumed(sessionId: string, references: readonly Record<string, unknown>[]): Promise<void> {
    for (const ref of references) {
      const taskId = String(ref.task_id || "");
      if (!taskId) continue;
      const record = await this.store.get(sessionId, taskId);
      if (record && record.delivered && !record.consumed) {
        await this.store.update(sessionId, taskId, {
          consumed: true,
          continuation_error: "",
        });
      }
    }
  }

  async continuationFailed(sessionId: string, error: string): Promise<void> {
    const records = await this.store.relevant(sessionId);
    for (const record of Object.values(records)) {
      if (record.delivered && !record.consumed) {
        await this.store.update(sessionId, String(record.task_id), {
          continuation_error: error,
        });
      }
    }
  }
}
