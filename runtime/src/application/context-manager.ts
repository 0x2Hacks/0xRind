import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { CancellationToken } from "../domain/cancellation.js";
import { CancelledError, PersistenceError, ProviderError } from "../domain/errors.js";
import {
  COMPACT_CONTINUATION_USER_CONTENT,
  COMPACT_HANDOFF_REASONING_CONTENT,
  TERMINAL_STATES,
  extractToolCallIds,
  isCompactBoundaryMessage,
  type ChatClient,
  type ModelCompletion,
} from "../domain/models.js";
import { imageBudgetExceeded } from "../infrastructure/images.js";
import {
  CONTEXT_RECORD_KINDS,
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

export function attachContextAnchor(
  usage: Record<string, unknown>,
  options: {
    contextStats: Record<string, unknown>;
    model?: string | null;
    compactGeneration?: number | null;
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
    lines.push("", ...CompactionHandoffBuilder.activeTruthLines(messages, toolRecords ?? []));
    return lines.join("\n");
  }

  /** Deterministic `## Active Truth & Superseded Artifacts` extract: latest
   * mutating call per file path becomes ACTIVE; paths fully overwritten by
   * write_file list their older versions under SUPERSEDED / DO NOT USE. */
  static activeTruthLines(
    messages: readonly Record<string, unknown>[],
    toolRecords: readonly Record<string, unknown>[],
  ): string[] {
    const records = new Map<string, Record<string, unknown>>();
    for (const record of toolRecords) {
      if (record && typeof record === "object" && record.id) {
        records.set(String(record.id), record);
      }
    }
    const mutations: Array<{ path: string; name: string }> = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const meta = (message.meta || message._rind_meta) as Record<string, unknown> | undefined;
      const metaCalls = Array.isArray(meta?.tool_calls) ? meta!.tool_calls : [];
      for (const call of calls) {
        const id = String((call as Record<string, unknown>)?.id || "");
        const name = String(
          ((call as Record<string, unknown>)?.function as Record<string, unknown> | undefined)?.name || "",
        );
        if (!id || (name !== "write_file" && name !== "edit_file")) continue;
        let raw: unknown =
          ((call as Record<string, unknown>)?.function as Record<string, unknown> | undefined)?.arguments;
        if (!raw) {
          for (const mc of metaCalls) {
            if (mc && typeof mc === "object" && String((mc as Record<string, unknown>).id || "") === id) {
              raw = (mc as Record<string, unknown>).raw_args ?? null;
              break;
            }
          }
        }
        if (!raw) raw = records.get(id)?.raw_args ?? null;
        mutations.push({ path: CompactionHandoffBuilder.pathFromRawArgs(raw), name });
      }
    }
    const latest = new Map<string, string>();
    const overwritten = new Set<string>();
    for (const mutation of mutations) {
      if (!mutation.path) continue;
      if (mutation.name === "write_file") overwritten.add(mutation.path);
      latest.set(mutation.path, mutation.name);
    }
    const lines = ["## Active Truth & Superseded Artifacts"];
    if (latest.size === 0) {
      lines.push(
        "ACTIVE: No authoritative file mutations were recorded in the compacted range; rely on the user requests and tool records above.",
        "SUPERSEDED / DO NOT USE: None recorded.",
      );
      return lines;
    }
    lines.push(
      "ACTIVE: files currently authoritative on disk; re-read these instead of trusting summarized numbers:",
      ...[...latest.entries()].map(([filePath, name]) => `- ${filePath} (latest mutation: ${name})`),
      "SUPERSEDED / DO NOT USE: replaced content that must not be cited again:",
      ...[...overwritten].map(filePath => `- versions of ${filePath} written before the latest write_file`),
    );
    return lines;
  }

  private static pathFromRawArgs(raw: unknown): string {
    if (typeof raw !== "string" || !raw) return "";
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const key of ["path", "file_path", "target_path"]) {
        const value = parsed[key];
        if (typeof value === "string" && value) return value;
      }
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
      if (message.role !== "user") continue;
      const meta = (message._rind_meta || message.meta) as Record<string, unknown> | undefined;
      const kind =
        meta && typeof meta === "object" && !Array.isArray(meta)
          ? String(meta.kind || "")
          : "";
      if (kind && CONTEXT_RECORD_KINDS.has(kind)) continue;
      if (typeof message.content !== "string") continue;
      const trimmed = message.content.trim();
      if (!trimmed) continue;
      if (message.content === COMPACT_CONTINUATION_USER_CONTENT) continue;
      if (
        trimmed.startsWith("<runtime_notification") ||
        trimmed.startsWith('{"runtime_notification":')
      ) {
        continue;
      }
      texts.push(message.content);
    }
    return texts;
  }

  private static lastContent(messages: readonly Record<string, unknown>[], role: string): string {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.role !== role || (role === "assistant" && msg.tool_calls)) continue;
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

    let record = this.buildCompaction(rawMessages, {
      toolRecords,
      previousCompaction: previous,
      createdAt,
      reason,
      phase,
      diagnostics,
      handoffMessages: contextMessages,
      strategy: "deterministic_fallback",
      // Only auto compaction keeps the recent-turn tail window; manual /compact
      // and overflow recovery must full-fold to guarantee headroom.
      keepRecentTokens: reason === "auto" ? this.tailWindowTokens(window) : 0,
    });

    const corpus = this.buildCompressionCorpus(contextMessages);
    let cut = (record.source as { message_end_index_exclusive: number }).message_end_index_exclusive;
    const retained = rawMessages.slice(cut);
    const retainedIds = new Set(retained.map(m => m.id).filter(Boolean));
    const retainedCalls = new Set<string>();
    for (const msg of retained) {
      for (const cid of this.toolCallIds(msg)) retainedCalls.add(cid);
    }
    let recentStart = corpus.findIndex(
      m => (m.id && retainedIds.has(m.id)) || (m.tool_call_id && retainedCalls.has(String(m.tool_call_id))),
    );
    if (recentStart === -1) recentStart = corpus.length;
    for (const msg of corpus) {
      delete msg.id;
    }

    if (
      recentStart < corpus.length &&
      (imageBudgetExceeded(corpus.slice(recentStart)) ||
        this._estimator.estimateMessages(corpus.slice(recentStart)).estimated_input_tokens >=
          Math.max(1, Math.floor(window / 2)))
    ) {
      record = this.buildCompaction(rawMessages, {
        toolRecords,
        previousCompaction: previous,
        createdAt,
        reason,
        phase,
        diagnostics,
        handoffMessages: contextMessages,
        strategy: "deterministic_fallback",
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
    },
  ): Record<string, unknown> {
    const handoffBuilder = new CompactionHandoffBuilder(this.maxExcerptChars);
    const created = options?.createdAt || new Date().toISOString();
    const boundaryIndex = handoffBuilder.latestBoundaryIndex(messages);
    const sourceStart = boundaryIndex >= 0 ? boundaryIndex + 1 : 0;
    const toolRecords = options?.toolRecords ?? [];
    const sourceEnd = this.retentionCut(
      messages,
      sourceStart,
      toolRecords,
      options?.keepRecentTokens ?? 0,
    );
    const sourceMessages = messages
      .slice(sourceStart, sourceEnd)
      .filter(m => !isCompactBoundaryMessage(m))
      .map(m => ({ ...m }));
    const corpusSource = options?.handoffMessages ?? sourceMessages;
    const corpusMessages = this.buildCompressionCorpus(corpusSource);
    const previousHandoff = CompactionHandoffBuilder.previousHandoff(options?.previousCompaction);
    const toolIds = handoffBuilder.collectToolCallIds(corpusMessages);
    const toolLines = handoffBuilder.renderToolLines(toolIds, toolRecords);
    const realUsers = CompactionHandoffBuilder.realUserContents(sourceMessages);
    const handoff = handoffBuilder.render(previousHandoff, corpusMessages, toolLines, realUsers, toolRecords);

    const source = {
      message_start_index: sourceStart,
      message_end_index_exclusive: sourceEnd,
      tool_call_ids: toolIds,
      history_digest: handoffBuilder.digest(corpusMessages, options?.previousCompaction),
    };

    const record: Record<string, unknown> = {
      id: randomUUID().replace(/-/g, ""),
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
    const toolSizes = new Map<string, string>();
    const toolImages = new Map<string, unknown>();
    for (const rec of toolRecords) {
      if (rec && typeof rec === "object" && rec.id) {
        const modelContent = rec.model_content;
        if (typeof modelContent === "string") {
          toolSizes.set(String(rec.id), modelContent);
        }
        toolImages.set(String(rec.id), rec.attachments ?? []);
      }
    }

    // messages.jsonl persists role:"tool" rows with an empty content; the real
    // output lives in the tool record's model_content, so sizing must splice it
    // back in (on copied rows) before estimating, or oversized turns collapse
    // into ~zero-token estimates and never trigger the full-fold fallback.
    const turnTokens = (start: number, end: number): number =>
      this._estimator.estimateMessages(
        messages.slice(start, end).map(m => {
          if (m.role !== "tool") return m;
          const persisted = toolSizes.get(String(m.tool_call_id || ""));
          return persisted === undefined ? m : { ...m, content: persisted };
        }),
      ).estimated_input_tokens;
    const turnImages = (start: number, end: number): Record<string, unknown>[] =>
      messages.slice(start, end).map(m => ({
        attachments:
          (m.tool_call_id ? toolImages.get(String(m.tool_call_id)) : undefined) ??
          m.attachments ??
          [],
      }));

    let [retainedStart, retainedEnd] = turns[turns.length - 1]!;
    const lastTurnTokens = turnTokens(retainedStart, retainedEnd);
    if (lastTurnTokens > keepRecentTokens) {
      return messages.length;
    }
    let retainedSize = lastTurnTokens;
    let retainedImgs = turnImages(retainedStart, retainedEnd);
    for (let i = turns.length - 2; i >= 0 && turns.length - 1 - i < 2; i -= 1) {
      const [tStart, tEnd] = turns[i]!;
      const tSize = turnTokens(tStart, tEnd);
      const imgs = [...turnImages(tStart, tEnd), ...retainedImgs];
      if (retainedSize + tSize > keepRecentTokens || imageBudgetExceeded(imgs)) {
        break;
      }
      retainedStart = tStart;
      retainedSize += tSize;
      retainedImgs = imgs;
    }
    return retainedStart <= turns[0]![0] ? messages.length : retainedStart;
  }

  /** Tail-window units: complete `user -> assistant (+ tool loop)` turns. A
   * turn starts at a user message and runs to the next user message, so an
   * assistant(tool_calls) <-> tool(tool_call_id) pairing can never be split. */
  private retentionTurns(
    messages: Record<string, unknown>[],
    sourceStart: number,
  ): Array<[number, number]> {
    const turns: Array<[number, number]> = [];
    let index = sourceStart;
    while (index < messages.length) {
      const message = messages[index]!;
      if (message.role !== "user") {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < messages.length && messages[end]!.role !== "user") {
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

const ANCHOR_RATIO_MIN = 0.2;
const ANCHOR_RATIO_MAX = 2.0;

function anchorRatio(serverInputTokens: number, localEstimatedInputTokens: number): number {
  const ratio = serverInputTokens / localEstimatedInputTokens;
  return Math.max(ANCHOR_RATIO_MIN, Math.min(ANCHOR_RATIO_MAX, ratio));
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
  /** The most recent N user-turn boundaries keep every message verbatim (default 3). */
  protectedTurns?: number;
  /** Preview characters kept from the head of a folded output (default 240). */
  previewChars?: number;
}

const DEFAULT_TOOL_OUTPUT_PRUNING: Required<ToolOutputPruningOptions> = {
  enabled: true,
  softPercent: 55,
  minChars: 2000,
  protectedTurns: 3,
  previewChars: 240,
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
    this.toolOutputPruning = {
      ...DEFAULT_TOOL_OUTPUT_PRUNING,
      ...(options?.toolOutputPruning && typeof options.toolOutputPruning === "object"
        ? options.toolOutputPruning
        : {}),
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
      const match = handoff.match(
        /(?:^|\n)#{0,2}\s*(?:User's original requests|用户原始请求)[^\n]*\n([\s\S]*?)(?=\n#{1,2}\s|\nLatest assistant message:|\nTool calls:|$)/i,
      );
      if (match && match[1]!.trim()) {
        const cleaned = match[1]
          .replace(/<\/?user_request>/g, "")
          .split("\n")
          .map(line => line.trim())
          .filter(Boolean)
          .join("\n");
        if (!cleaned) return null;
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
   * messages, internal views, and tool_call_id pairing are never touched;
   * folding is deterministic per (estimate, boundary) so the request prefix
   * stays stable between user turns.
   */
  pruneToolOutputsForRequest(
    messages: readonly Record<string, unknown>[],
    estimate: ContextEstimate,
    contextWindowTokens: number,
  ): { messages: Record<string, unknown>[]; folded: number; charsSaved: number } | null {
    const cfg = this.toolOutputPruning;
    if (!cfg.enabled) return null;
    const softThreshold = Math.max(
      1,
      Math.floor((Math.max(1, contextWindowTokens) * Math.min(100, Math.max(1, cfg.softPercent))) / 100),
    );
    if (estimate.estimated_input_tokens < softThreshold) return null;
    const userBoundaries: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i]!.role === "user") userBoundaries.push(i);
    }
    const protectedCount = Math.max(0, Math.trunc(cfg.protectedTurns));
    if (userBoundaries.length <= protectedCount) return null;
    const pruneBefore = userBoundaries[userBoundaries.length - protectedCount]!;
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
    }
    let folded = 0;
    let charsSaved = 0;
    const out = messages.map((message, index) => {
      if (index >= pruneBefore) return message;
      if (message.role !== "tool") return message;
      const content = message.content;
      if (typeof content !== "string" || content.length <= cfg.minChars) return message;
      const callId = String(message.tool_call_id || "");
      const preview = content.slice(0, Math.max(1, Math.trunc(cfg.previewChars)));
      folded += 1;
      charsSaved += content.length - preview.length;
      const placeholder =
        `[tool output pruned for request budget] tool=${toolNames.get(callId) || "unknown"} ` +
        `chars=${content.length} tool_call_id=${callId || "unknown"} ` +
        `full_output=persisted in this session's tool records (tool_calls.jsonl); re-read on demand\n` +
        `--- preview ---\n${preview}`;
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
      toolSchemas?: readonly Record<string, unknown>[] | null;
      deliveryWake?: boolean;
    },
  ): Promise<ContextBuildResult> {
    let persistedMessages: Record<string, unknown>[];
    try {
      persistedMessages = await session.getMessagesSlice({
        includeInternal: true,
        includeIds: options?.includeIds ?? false,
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
    let finalEstimate = this._estimator.estimateMessages(messages, { toolSchemas: options?.toolSchemas });

    let droppedCount = 0;
    while (
      (options?.allowRescue ?? false) &&
      finalEstimate.over_hard_limit &&
      finalMessages.length > 1
    ) {
      const previousTokens = finalEstimate.estimated_input_tokens;
      [messages, finalMessages] = this.rescueContext(messages, finalMessages);
      finalEstimate = this._estimator.estimateMessages(messages, { toolSchemas: options?.toolSchemas });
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

    // Soft tool-output pruning (view-only) shrinks the outbound request when the
    // raw estimate crosses the soft threshold. Pressure status, usage percent,
    // and the auto-compact decision are then computed on the pruned view, so
    // pruning genuinely defers auto compaction. internal_messages and persisted
    // JSONL keep the full contents; stats carry both estimates.
    let modelMessages = finalMessages;
    let effectiveEstimate = finalEstimate;
    const pruned = this.pruneToolOutputsForRequest(finalMessages, finalEstimate, contextWindowTokens);
    if (pruned) {
      modelMessages = pruned.messages;
      effectiveEstimate = this._estimator.estimateMessages(modelMessages, {
        toolSchemas: options?.toolSchemas,
      });
    }
    const autoCompactStatus = await this.buildTokenPressureStatus(session, effectiveEstimate);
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
      stats.tool_output_pruning = {
        applied: true,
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

  private async buildTokenPressureStatus(
    session: JsonlSessionStore,
    finalEstimate: ContextEstimate,
  ): Promise<Record<string, unknown>> {
    const budget = this._estimator.budget;
    const compactGeneration = await this.getCompactGeneration(session);
    const usage = await this.getLatestAssistantSamplingUsage(session);
    const anchor = this.resolveUsageAnchor({
      usage,
      currentTokens: finalEstimate.estimated_input_tokens,
      compactGeneration,
      model: session.model,
    });

    let localDelta = 0;
    let activeTokens = finalEstimate.estimated_input_tokens;
    let tokenSource = "local_estimate";
    if (anchor.usable) {
      const anchorLocal = anchor.local_estimated_input_tokens as number;
      const anchorServer = anchor.server_input_tokens as number;
      localDelta = Math.max(0, finalEstimate.estimated_input_tokens - anchorLocal);
      const ratio = anchorRatio(anchorServer, anchorLocal);
      activeTokens = anchorServer + Math.trunc(localDelta * ratio);
      tokenSource = "assistant_usage_plus_local_delta";
    }

    const limit = budget.resolvedAutoCompactTokenLimit();
    const reached = Boolean(budget.auto_compact_enabled && activeTokens >= limit);
    return {
      auto_compact_enabled: Boolean(budget.auto_compact_enabled),
      auto_compact_token_limit_reached: reached,
      auto_compact_active_tokens: activeTokens,
      auto_compact_token_source: tokenSource,
      auto_compact_compact_generation: compactGeneration,
      auto_compact_anchor_usable: Boolean(anchor.usable),
      auto_compact_anchor_fallback_reason: anchor.fallback_reason,
      auto_compact_anchor_input_tokens: anchor.server_input_tokens,
      auto_compact_anchor_local_estimated_input_tokens: anchor.local_estimated_input_tokens,
      auto_compact_anchor_compact_generation: anchor.compact_generation,
      auto_compact_anchor_model: anchor.model,
      auto_compact_anchor_model_status: anchor.model_status,
      auto_compact_local_delta_tokens: localDelta,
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
  }): Record<string, unknown> {
    const result: Record<string, unknown> = {
      usable: false,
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

    result.server_input_tokens = serverInputTokens;
    result.local_estimated_input_tokens = localEstimate;
    result.compact_generation = anchorGeneration;
    result.model = anchorModel;

    if (localEstimate === null) {
      result.fallback_reason = "invalid_anchor_local_estimate";
      return result;
    }
    if (anchorGeneration !== options.compactGeneration) {
      result.fallback_reason = "compact_generation_mismatch";
      return result;
    }
    if (options.currentTokens < localEstimate) {
      result.fallback_reason = "current_estimate_below_anchor";
      return result;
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
  },
): Record<string, unknown> {
  const safeStats = stats && typeof stats === "object" ? stats : {};
  const estimator = options?.estimator ?? new ContextEstimator();
  const sections = buildSnapshotSections(messages, estimator);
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
  const orderedSections = sections
    .sort((a, b) => Number(a._order) - Number(b._order))
    .map(({ _order, ...rest }) => rest);
  return {
    captured_at: options?.capturedAt || localIsoTimestamp(),
    turn_id: String(turnId || ""),
    estimated_total: estimatedTotal,
    context_window_tokens: positiveInt(
      safeStats.context_window_tokens,
      DEFAULT_CONTEXT_WINDOW_TOKENS,
    ),
    sections: orderedSections,
  };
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
    Math.max(0, Math.trunc(estimator.estimateMessages([msg]).estimated_input_tokens));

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
