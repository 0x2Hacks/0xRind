import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AgentRuntime,
  COMPACT_CONTINUATION_USER_CONTENT,
  COMPACT_HANDOFF_REASONING_CONTENT,
  CompactionService,
  ContextBudget,
  ContextEstimator,
  ContextManager,
  DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DefaultToolRegistry,
  JsonlSessionStore,
  MessageStreamParser,
  ProviderError,
  SkillRepository,
  SkillTurnCoordinator,
  ToolCallProcessor,
  ToolExecutor,
  ToolResultNormalizer,
  ToolSpec,
  TurnRunner,
  applyLatestCompactBoundary,
  attachContextAnchor,
  buildPlanSnapshot,
  buildContextSnapshot,
  buildRindDocContext,
  buildUsageRecord,
  buildCompactPrompt,
  extractUsageDict,
  isCompactBoundaryMessage,
  normalizeSamplingUsage,
  validateCompactHandoffBoundary,
  validateModelMessageBoundary,
  writePlan,
} from "../dist/index.js";

class ScriptedCompactChatClient {
  constructor({ createSteps = [], streamSteps = [] } = {}) {
    this.model = "scripted-compact-model";
    this.createSteps = [...createSteps];
    this.streamSteps = [...streamSteps];
    this.createCalls = [];
    this.streamCalls = [];
  }

  async create(messages, tools, cancellationToken, options = {}) {
    const cloned = structuredClone(messages);
    this.createCalls.push({ messages: cloned, tools, options });
    const step = this.createSteps.shift() || { content: "Compacted handoff summary." };
    if (typeof step.onCall === "function") {
      await step.onCall({ messages: cloned, options });
    }
    if (step.error) {
      throw step.error;
    }
    return {
      content: step.content ?? "Compacted handoff summary.",
      tool_calls: step.tool_calls || [],
      usage: step.usage || {
        input_tokens: 90,
        output_tokens: 30,
        cached_input_tokens: 10,
        reasoning_output_tokens: 5,
      },
      reasoning_content: null,
      finish_reason: step.finish_reason ?? "stop",
    };
  }

  async *stream(messages, tools, cancellationToken, options = {}) {
    const cloned = structuredClone(messages);
    this.streamCalls.push({ messages: cloned, tools, options });
    const step = this.streamSteps.shift() || { text: "Done." };
    if (typeof step.onCall === "function") {
      await step.onCall({ messages: cloned, options });
    }
    if (step.error) {
      throw step.error;
    }
    if (step.tool_calls) {
      for (const tc of step.tool_calls) {
        yield { kind: "tool_start", tool_call_id: tc.id, tool_name: tc.name };
        yield {
          kind: "tool_arguments_delta",
          tool_call_id: tc.id,
          tool_name: tc.name,
          arguments: tc.arguments,
        };
        yield { kind: "tool_end", tool_call_id: tc.id, tool_name: tc.name };
      }
      yield {
        kind: "usage",
        usage: step.usage || {
          input_tokens: 120,
          output_tokens: 20,
          cached_tokens: 0,
          reasoning_tokens: 0,
        },
      };
      yield { kind: "completed", stop_reason: "tool_calls" };
      return;
    }
    if (step.text) {
      yield { kind: "text_delta", text: step.text };
    }
    yield {
      kind: "usage",
      usage: step.usage || {
        input_tokens: 110,
        output_tokens: 25,
        cached_tokens: 22,
        reasoning_tokens: 4,
      },
    };
    yield { kind: "completed", stop_reason: "stop" };
  }
}

function makeRegistry(specs = []) {
  const readSpec = new ToolSpec({
    name: "read_file",
    description: "Read file stub",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    handler: async args => JSON.stringify({ ok: true, tool: "read_file", data: { path: args.path } }),
  });
  return new DefaultToolRegistry([readSpec, ...specs]);
}

test("usage extraction, sampling normalization, context anchoring, and usage record construction", () => {
  assert.equal(extractUsageDict(null), null);
  assert.equal(extractUsageDict(undefined), null);
  assert.equal(extractUsageDict("not-an-object"), null);

  // OpenAI Chat Completions nested usage format
  const chatExtracted = extractUsageDict({
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 250,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 80 },
    },
  });
  assert.deepEqual(chatExtracted, {
    input_tokens: 1000,
    cached_input_tokens: 400,
    output_tokens: 250,
    reasoning_output_tokens: 80,
    total_tokens: 1250,
  });

  // Responses / normalized usage format with explicit total_tokens
  const responsesExtracted = extractUsageDict({
    input_tokens: 500,
    cached_input_tokens: 125,
    output_tokens: 100,
    reasoning_output_tokens: 30,
    total_tokens: 600,
  });
  assert.deepEqual(responsesExtracted, {
    input_tokens: 500,
    cached_input_tokens: 125,
    output_tokens: 100,
    reasoning_output_tokens: 30,
    total_tokens: 600,
  });

  const normalized = normalizeSamplingUsage(chatExtracted, {
    samplingKind: "assistant",
    contextWindowTokens: 2000,
  });
  assert.equal(normalized.sampling_kind, "assistant");
  assert.equal(normalized.input_tokens, 1000);
  assert.equal(normalized.cached_input_tokens, 400);
  assert.equal(normalized.cache_hit_rate, 0.4);
  assert.equal(normalized.output_tokens, 250);
  assert.equal(normalized.reasoning_output_tokens, 80);
  assert.equal(normalized.total_tokens, 1250);
  assert.equal(normalized.context_window_tokens, 2000);
  assert.equal(normalized.context_usage_percent, 0.5);

  // Zero input tokens clamps cache_hit_rate to 0 and non-positive window clamps to 1
  const zeroInput = normalizeSamplingUsage(
    { input_tokens: 0, cached_input_tokens: 50, output_tokens: 12 },
    { samplingKind: "compact", contextWindowTokens: 0 },
  );
  assert.equal(zeroInput.cache_hit_rate, 0);
  assert.equal(zeroInput.context_window_tokens, 1);
  assert.equal(zeroInput.context_usage_percent, 0);

  // attachContextAnchor requires positive estimated_input_tokens and compactGeneration
  const unanchoredMissingGen = attachContextAnchor(normalized, {
    contextStats: { estimated_input_tokens: 900, estimated_chars: 3150, message_count: 6 },
    model: "gpt-5.4",
    compactGeneration: 0,
  });
  assert.equal("anchor" in unanchoredMissingGen, false);

  const unanchoredMissingTokens = attachContextAnchor(normalized, {
    contextStats: { estimated_input_tokens: 0, estimated_chars: 0, message_count: 1 },
    model: "gpt-5.4",
    compactGeneration: 1,
  });
  assert.equal("anchor" in unanchoredMissingTokens, false);

  const anchored = attachContextAnchor(normalized, {
    contextStats: { estimated_input_tokens: 920, estimated_chars: 3220, message_count: 7 },
    model: "  gpt-5.4  ",
    compactGeneration: 2,
  });
  assert.equal(anchored.anchor.local_estimated_input_tokens, 920);
  assert.equal(anchored.anchor.local_estimated_chars, 3220);
  assert.equal(anchored.anchor.context_message_count, 7);
  assert.equal(anchored.anchor.compact_generation, 2);
  assert.equal(anchored.anchor.model, "gpt-5.4");
  assert.match(anchored.anchor.created_at, /^\d{4}-\d{2}-\d{2}T/);

  // buildUsageRecord copies only USAGE_RECORD_FIELDS and attaches metadata
  const ledgerRecord = buildUsageRecord(
    { ...anchored, ignored_extra_field: "drop-me" },
    { sessionId: "sess_123", model: "gpt-5.4", ts: "2026-11-11T10:00:00+08:00" },
  );
  assert.equal(ledgerRecord.ts, "2026-11-11T10:00:00+08:00");
  assert.equal(ledgerRecord.session_id, "sess_123");
  assert.equal(ledgerRecord.model, "gpt-5.4");
  assert.equal(ledgerRecord.input_tokens, 1000);
  assert.equal(ledgerRecord.cache_hit_rate, 0.4);
  assert.equal("anchor" in ledgerRecord, false);
  assert.equal("ignored_extra_field" in ledgerRecord, false);

  const autoTsRecord = buildUsageRecord(normalized, { sessionId: "sess_auto", model: "o3" });
  assert.match(String(autoTsRecord.ts), /^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}$/);
});

test("ContextBudget, ContextEstimator, and ContextManager token pressure & anchor delta thresholds", async t => {
  assert.equal(DEFAULT_CONTEXT_WINDOW_TOKENS, 256000);
  assert.equal(DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT, 75);

  const defaultBudget = ContextBudget.default();
  assert.equal(defaultBudget.resolvedContextWindowTokens(), 256000);
  assert.equal(defaultBudget.resolvedAutoCompactTokenLimitPercent(), 75);
  assert.equal(defaultBudget.resolvedAutoCompactTokenLimit(), 192000);

  const smallBudget = new ContextBudget({
    contextWindowTokens: 1000,
    autoCompactTokenLimitPercent: 80,
    hardLimitTokens: 900,
  });
  assert.equal(smallBudget.resolvedAutoCompactTokenLimit(), 800);
  assert.equal(smallBudget.resolvedHardLimitTokens(), 900);

  const estimator = new ContextEstimator(smallBudget);
  const asciiEst = estimator.estimateMessages([{ role: "user", content: "a".repeat(350) }]);
  const cjkEst = estimator.estimateMessages([{ role: "user", content: "中".repeat(350) }]);
  assert.ok(
    cjkEst.estimated_input_tokens > asciiEst.estimated_input_tokens * 2,
    `Expected CJK token estimate (${cjkEst.estimated_input_tokens}) > 2x ASCII (${asciiEst.estimated_input_tokens})`,
  );

  const withImageEst = estimator.estimateMessages([
    {
      role: "user",
      content: "Inspect screenshot",
      attachments: [{ path: "attachments/img.png", mime_type: "image/png", width: 640, height: 320 }],
    },
  ]);
  // 640/32 * 320/32 * 2 = 20 * 10 * 2 = 400 image tokens plus text overhead
  assert.ok(withImageEst.estimated_input_tokens >= 400);

  const schemaTokens = estimator.estimateToolSchemas([
    {
      type: "function",
      function: {
        name: "search_code",
        description: "Search repository files",
        parameters: { type: "object", properties: { query: { type: "string" } } },
      },
    },
  ]);
  assert.ok(schemaTokens > 0);

  // Verify usage-anchor delta triggers auto_compact_token_limit_reached even when raw local estimate is below limit
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-ctx-pressure-"));
  const sessionsDir = path.join(tmp, "sessions");
  const workspace = path.join(tmp, "workspace");
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const store = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "scripted-compact-model",
    provider: "openai",
    systemPrompt: "System prompt.",
  });
  await store.initialize();
  await store.persistUserInput("First short message");
  await store.persistMessage("assistant", "First short reply");

  const manager = new ContextManager({ estimator });
  const baseBuild = await manager.buildMessagesAsync(store, { includeSkillCatalog: false });
  assert.equal(baseBuild.stats.auto_compact_token_source, "local_estimate");
  assert.equal(baseBuild.decisions.auto_compact_token_limit_reached, false);

  // Persist assistant sampling usage anchored near the 800-token threshold (790 server input tokens)
  const anchoredUsage = attachContextAnchor(
    normalizeSamplingUsage(
      { input_tokens: 790, output_tokens: 20, cached_input_tokens: 0 },
      { samplingKind: "assistant", contextWindowTokens: 1000 },
    ),
    {
      contextStats: baseBuild.stats,
      model: "scripted-compact-model",
      compactGeneration: await store.getCompactGeneration(),
    },
  );
  await store.persistSamplingUsage(anchoredUsage);

  // Append more user text so local delta pushes server_input_tokens + scaled_delta >= 800
  await store.persistUserInput("Additional follow-up details ".repeat(8));
  const deltaBuild = await manager.buildMessagesAsync(store, { includeSkillCatalog: false });
  assert.equal(deltaBuild.stats.auto_compact_anchor_usable, true);
  assert.equal(deltaBuild.stats.auto_compact_token_source, "assistant_usage_plus_local_delta");
  assert.equal(deltaBuild.decisions.auto_compact_token_limit_reached, true);

  // Changing session model invalidates anchor with model_mismatch fallback
  await store.updateSelection("openai", "different-model");
  const mismatchBuild = await manager.buildMessagesAsync(store, { includeSkillCatalog: false });
  assert.equal(mismatchBuild.stats.auto_compact_anchor_usable, false);
  assert.equal(mismatchBuild.stats.auto_compact_anchor_fallback_reason, "model_mismatch");
  assert.equal(mismatchBuild.stats.auto_compact_token_source, "local_estimate");
});

test("TurnRunner auto-compacts before first sampling when token threshold is reached, and guards manual compact on empty session", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-auto-compact-"));
  const sessionsDir = path.join(tmp, "sessions");
  const workspace = path.join(tmp, "workspace");
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const emptyStore = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "scripted-compact-model",
    provider: "openai",
    systemPrompt: "System prompt.",
  });
  await emptyStore.initialize();

  const registry = makeRegistry();
  const emptyClient = new ScriptedCompactChatClient();
  const emptyRunner = new TurnRunner({
    chatClient: emptyClient,
    toolProcessor: new ToolCallProcessor({
      toolExecutor: new ToolExecutor(registry),
      toolResultNormalizer: new ToolResultNormalizer(),
    }),
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager: new ContextManager(),
    compactionService: new CompactionService(),
  });
  const emptyRuntime = new AgentRuntime({
    turnRunner: emptyRunner,
    sessionStore: emptyStore,
  });

  await assert.rejects(
    () => emptyRuntime.compactContext("manual"),
    /Not enough messages to compact\. Send a message first\./,
  );

  // Now populate a session whose token estimate exceeds a tight auto-compact window (200 * 50% = 100 tokens)
  const store = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "scripted-compact-model",
    provider: "openai",
    systemPrompt: "System prompt.",
  });
  await store.initialize();
  await store.persistUserInput("Historical context item alpha ".repeat(20));
  await store.persistMessage("assistant", "Completed alpha work ".repeat(20));

  const usageRecords = [];
  const client = new ScriptedCompactChatClient({
    createSteps: [{ content: "Auto-compacted summary: alpha module finished." }],
    streamSteps: [{ text: "Proceeding with beta after auto-compaction." }],
  });
  const contextManager = new ContextManager({
    estimator: new ContextEstimator(
      new ContextBudget({
        contextWindowTokens: 200,
        autoCompactTokenLimitPercent: 50,
      }),
    ),
  });
  const runner = new TurnRunner({
    chatClient: client,
    toolProcessor: new ToolCallProcessor({
      toolExecutor: new ToolExecutor(registry),
      toolResultNormalizer: new ToolResultNormalizer(),
    }),
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager,
    compactionService: new CompactionService({
      usageRecorder: rec => usageRecords.push(rec),
    }),
    usageRecorder: rec => usageRecords.push(rec),
  });
  const runtime = new AgentRuntime({
    turnRunner: runner,
    sessionStore: store,
  });

  const events = [];
  for await (const ev of runtime.runTurn({ query: "Start beta work" })) {
    events.push(ev);
  }

  assert.equal(client.createCalls.length, 1, "Expected 1 compaction LLM call");
  assert.equal(client.streamCalls.length, 1, "Expected 1 assistant stream call after auto-compaction");

  const compactedEv = events.find(e => e.type === "context_compacted");
  assert.ok(compactedEv, "Expected context_compacted event");
  assert.equal(compactedEv.record.reason, "auto");
  assert.equal(compactedEv.record.phase, "mid_turn");
  assert.equal(compactedEv.record.strategy, "llm_inline");
  assert.equal(compactedEv.record.diagnostics?.auto_compact_phase_detail, "before_first_sampling");

  // Streamed assistant call sees the compacted handoff instead of raw historical messages
  const streamedContents = client.streamCalls[0].messages.map(m => String(m.content || ""));
  assert.ok(streamedContents.some(c => c.includes("Auto-compacted summary: alpha module finished.")));
  assert.equal(
    streamedContents.some(c => c.includes("Historical context item alpha")),
    false,
  );
  assert.ok(usageRecords.some(r => r.sampling_kind === "compact"));
  assert.ok(usageRecords.some(r => r.sampling_kind === "assistant"));
});

test("AgentRuntime and CompactionService recover from context_length_exceeded via compaction retry, rescueContext, and deterministic fallback", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-overflow-recovery-"));
  const sessionsDir = path.join(tmp, "sessions");
  const workspace = path.join(tmp, "workspace");
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const store = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "scripted-compact-model",
    provider: "openai",
    systemPrompt: "System prompt.",
  });
  await store.initialize();
  await store.persistUserInput("Large prior turn input: " + "X".repeat(2400));
  await store.persistMessage("assistant", "Large prior turn output: " + "Y".repeat(2400));

  // 1) CompactionService.compactAsync retries on context_length_exceeded by shrinking effectiveWindow,
  //    and appends active plan snapshot + taskReferences.
  writePlan(
    [
      { step: "Audit overflow path", status: "completed" },
      { step: "Verify rescue fallback", status: "in_progress" },
    ],
    store.sessionBasePath,
  );

  const compactRetryClient = new ScriptedCompactChatClient({
    createSteps: [
      {
        error: new ProviderError("prompt is too long", {
          status: "rejected",
          code: "context_length_exceeded",
        }),
      },
      { content: "Handoff after shrinking summary window." },
    ],
  });
  const serviceWithPlan = new CompactionService({
    planSnapshotProvider: buildPlanSnapshot,
  });
  const preCompactCtx = await new ContextManager().buildMessagesAsync(store, {
    includeIds: true,
    includeSkillCatalog: false,
  });
  const retryRecord = await serviceWithPlan.compactAsync(
    store,
    preCompactCtx.messages,
    compactRetryClient,
    {
      reason: "manual",
      phase: "manual",
      contextStats: { context_window_tokens: 9000 },
      taskReferences: [
        { task_id: "task_abc", status: "running", notify: "on_exit", origin_tool_call_id: "tc_1" },
      ],
    },
  );
  assert.equal(compactRetryClient.createCalls.length, 2);
  assert.ok(
    compactRetryClient.createCalls[1].options.maxOutputTokens <
      compactRetryClient.createCalls[0].options.maxOutputTokens,
    "Second summary attempt must shrink maxOutputTokens budget",
  );
  assert.equal(retryRecord.strategy, "llm_inline");
  assert.match(retryRecord.handoff_message.content, /Handoff after shrinking summary window\./);
  assert.match(retryRecord.handoff_message.content, /Plan state at compact boundary:/);
  assert.match(retryRecord.handoff_message.content, /Verify rescue fallback/);
  assert.match(retryRecord.handoff_message.content, /Managed task references \(runtime facts\):/);
  assert.match(retryRecord.handoff_message.content, /task_abc/);

  // 2) CompactionService.compactAsync falls back to deterministic_fallback on non-overflow error
  await store.persistUserInput("Post-compact message before deterministic fallback");
  await store.persistMessage("assistant", "Post-compact assistant reply");
  const failingSummaryClient = new ScriptedCompactChatClient({
    createSteps: [
      {
        error: new ProviderError("upstream gateway unavailable", {
          status: "unavailable",
          code: "upstream_down",
        }),
      },
    ],
  });
  const fallbackCtx = await new ContextManager().buildMessagesAsync(store, {
    includeIds: true,
    includeSkillCatalog: false,
  });
  const fallbackRecord = await serviceWithPlan.compactAsync(
    store,
    fallbackCtx.messages,
    failingSummaryClient,
    { reason: "manual", phase: "manual" },
  );
  assert.equal(fallbackRecord.strategy, "deterministic_fallback");
  assert.equal(fallbackRecord.fallback_error.status, "unavailable");
  assert.match(
    fallbackRecord.handoff_message.content,
    /This is a deterministic handoff generated from persisted session events\./,
  );
  assert.match(fallbackRecord.handoff_message.content, /Previous compact handoff:/);

  // 3) TurnRunner automatic recovery on 2 consecutive context_length_exceeded errors during stream():
  //    1st overflow -> mid-turn compaction (reason: "context_length_error")
  //    2nd overflow -> reduceHardLimit + forceRescueNextBuild ("[DROPPED FOR CONTEXT RESCUE]") -> succeeds,
  //    and restores original hard_limit_tokens in finally!
  const turnStore = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "scripted-compact-model",
    provider: "openai",
    systemPrompt: "System prompt.",
  });
  await turnStore.initialize();
  await turnStore.persistUserInput("Turn 1 heavy payload " + "A".repeat(1600));
  await turnStore.persistMessage("assistant", "Turn 1 heavy response " + "B".repeat(1600));

  const overflowClient = new ScriptedCompactChatClient({
    createSteps: [{ content: "Detailed compacted handoff " + "H".repeat(900) }],
    streamSteps: [
      {
        error: new ProviderError("context_length_exceeded on attempt 1", {
          status: "rejected",
          code: "context_length_exceeded",
        }),
      },
      {
        error: new ProviderError("context_length_exceeded on attempt 2", {
          status: "rejected",
          code: "context_length_exceeded",
        }),
      },
      { text: "Recovered after compaction + context rescue!" },
    ],
  });

  const budget = new ContextBudget({
    contextWindowTokens: 500,
    // Low hard limit on purpose: since context_length_error compaction now
    // full-folds (keepRecentTokens 0), the post-compact context must still sit
    // above the hard limit so the rescue pass has something to shrink.
    hardLimitTokens: 120,
    autoCompactEnabled: false,
  });
  const contextManager = new ContextManager({
    estimator: new ContextEstimator(budget),
  });
  const registry = makeRegistry();
  const runner = new TurnRunner({
    chatClient: overflowClient,
    toolProcessor: new ToolCallProcessor({
      toolExecutor: new ToolExecutor(registry),
      toolResultNormalizer: new ToolResultNormalizer(),
    }),
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager,
    compactionService: new CompactionService(),
  });
  const runtime = new AgentRuntime({ turnRunner: runner, sessionStore: turnStore });

  const turnEvents = [];
  for await (const ev of runtime.runTurn({ query: "Continue after overflow" })) {
    turnEvents.push(ev);
  }

  assert.equal(overflowClient.createCalls.length, 1);
  assert.equal(overflowClient.streamCalls.length, 3);
  const recoveryCompactEv = turnEvents.find(e => e.type === "context_compacted");
  assert.ok(recoveryCompactEv);
  assert.equal(recoveryCompactEv.record.reason, "context_length_error");
  assert.equal(
    recoveryCompactEv.record.diagnostics?.auto_compact_phase_detail,
    "context_length_recovery",
  );
  assert.ok(
    overflowClient.streamCalls[2].messages.some(m =>
      String(m.content || "").includes("[DROPPED FOR CONTEXT RESCUE]"),
    ),
    "Second overflow retry must shrink context with [DROPPED FOR CONTEXT RESCUE]",
  );
  assert.ok(
    turnEvents.some(
      e =>
        e.type === "assistant_message_completed" &&
        e.content === "Recovered after compaction + context rescue!",
    ),
  );
  assert.equal(
    budget.hard_limit_tokens,
    120,
    "Original hard_limit_tokens must be restored after turn completes",
  );
});

test("compaction boundary persistence, RIND.md + active skill re-injection, and steering/follow-up queue preservation across compaction", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-boundary-skills-queues-"));
  const rindHome = path.join(tmp, "home");
  const sessionsDir = path.join(tmp, "sessions");
  const workspace = path.join(tmp, "workspace");
  const skillDir = path.join(workspace, ".agents", "skills", "deploy-check");
  await mkdir(rindHome, { recursive: true });
  await mkdir(skillDir, { recursive: true });

  const prevHome = process.env.RIND_HOME;
  process.env.RIND_HOME = rindHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.RIND_HOME;
    else process.env.RIND_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  await writeFile(path.join(rindHome, "RIND.md"), "User rule: Always run deterministic tests.", "utf8");
  await writeFile(path.join(workspace, "RIND.md"), "Project rule: Keep CLI separate from runtime.", "utf8");
  await writeFile(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      "name: deploy-check",
      "description: Verify deployment readiness checklist",
      "---",
      "Step 1: Verify health endpoint.",
      "Step 2: Check rollback tag.",
    ].join("\n"),
    "utf8",
  );

  const store = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "scripted-compact-model",
    provider: "openai",
    systemPrompt: "Base system prompt.",
  });
  await store.initialize();

  const skillRepo = new SkillRepository(workspace);
  const skills = new SkillTurnCoordinator(skillRepo, { catalog: true });
  const registry = makeRegistry();
  const contextManager = new ContextManager({
    estimator: new ContextEstimator(
      new ContextBudget({
        contextWindowTokens: 4000,
        autoCompactEnabled: false,
      }),
    ),
    rindDocProvider: () => buildRindDocContext(workspace),
  });

  let runtimeRef = null;
  const client = new ScriptedCompactChatClient({
    createSteps: [
      {
        content: "Handoff summary: initial deploy-check setup completed.",
        onCall: async () => {
          // Queue both steering and follow-up inputs WHILE manual compaction is in-flight!
          const steerAck = runtimeRef.submitSteering("Include canary verification note");
          const followAck = runtimeRef.submitFollowUp("Run post-compact verification with $deploy-check");
          assert.equal(steerAck.accepted, true);
          assert.equal(followAck.accepted, true);
        },
      },
    ],
    streamSteps: [
      { text: "Initial skill turn complete." },
      { text: "Post-compaction steering turn complete." },
      { text: "Post-compaction follow-up turn handled $deploy-check!" },
    ],
  });

  const runner = new TurnRunner({
    chatClient: client,
    toolProcessor: new ToolCallProcessor({
      toolExecutor: new ToolExecutor(registry),
      toolResultNormalizer: new ToolResultNormalizer(),
    }),
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager,
    compactionService: new CompactionService(),
    skills,
  });
  const runtime = new AgentRuntime({
    turnRunner: runner,
    sessionStore: store,
    skills,
  });
  runtimeRef = runtime;

  // Turn 1: invoke $deploy-check so skill_snapshot + skill_catalog are active before compaction
  for await (const _ev of runtime.runTurn({ query: "Prepare release using $deploy-check" })) {
    // drain
  }
  assert.equal(await store.getCompactGeneration(), 1);

  // Turn 2: run manual compaction; onCall queues steering + follow-up mid-compaction!
  const compactTurnEvents = [];
  for await (const ev of runtime.runTurn({ compact: "manual" })) {
    compactTurnEvents.push(ev);
  }

  // Verify boundary persistence & isCompactBoundaryMessage / applyLatestCompactBoundary
  assert.equal(await store.getCompactGeneration(), 2);
  const rawMessages = await store.loadMessages();
  const boundaryMsgs = rawMessages.filter(m => isCompactBoundaryMessage(m));
  assert.equal(boundaryMsgs.length, 1);
  assert.equal(isCompactBoundaryMessage({ role: "assistant", content: "ordinary" }), false);

  const compactions = [await store.getLatestCompaction()];
  const projected = applyLatestCompactBoundary(rawMessages, compactions);
  assert.equal(projected.some(m => isCompactBoundaryMessage(m)), false);
  assert.ok(projected.some(m => m.role === "user" && m.content === COMPACT_CONTINUATION_USER_CONTENT));
  assert.ok(
    projected.some(
      m =>
        m.role === "assistant" &&
        m.reasoning_content === COMPACT_HANDOFF_REASONING_CONTENT &&
        String(m.content).includes("Handoff summary: initial deploy-check setup completed."),
    ),
  );

  // Verify queued follow-up and steering were both preserved and delivered after manual compaction!
  const deliveredModes = compactTurnEvents
    .filter(e => e.type === "queued_input_delivered")
    .map(e => e.mode);
  assert.ok(deliveredModes.includes("follow_up"), "Expected queued follow_up delivery after compaction");
  assert.ok(deliveredModes.includes("steering"), "Expected queued steering delivery after compaction");

  // Verify post-compaction model requests contain:
  // 1) Re-injected user & project RIND.md
  // 2) Re-injected <available_skills> catalog
  // 3) Compacted handoff summary
  // 4) Steering continuation (streamCalls[1]) AND follow-up $deploy-check skill snapshot (streamCalls[2])!
  assert.equal(client.streamCalls.length, 3);
  const steeringSent = client.streamCalls[1].messages;
  const followUpSent = client.streamCalls[2].messages;

  const systemText = followUpSent
    .filter(m => m.role === "system")
    .map(m => String(m.content || ""))
    .join("\n");
  assert.match(systemText, /User rule: Always run deterministic tests\./);
  assert.match(systemText, /Project rule: Keep CLI separate from runtime\./);
  assert.match(systemText, /<available_skills>/);
  assert.match(systemText, /deploy-check/);

  const steeringNonSystem = steeringSent
    .filter(m => m.role !== "system")
    .map(m => String(m.content || ""))
    .join("\n");
  assert.match(steeringNonSystem, /Handoff summary: initial deploy-check setup completed\./);
  assert.match(steeringNonSystem, /Include canary verification note/);

  const followUpNonSystem = followUpSent
    .filter(m => m.role !== "system")
    .map(m => String(m.content || ""))
    .join("\n");
  assert.match(followUpNonSystem, /Handoff summary: initial deploy-check setup completed\./);
  assert.match(followUpNonSystem, /Step 1: Verify health endpoint\./);
});


test("context estimates track nested mutations and include tool schemas in pressure exactly once", async t => {
  const estimator = new ContextEstimator(new ContextBudget({ contextWindowTokens: 1000, hardLimitTokens: 900 }));
  const message = { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "a".repeat(100) } }] };
  const before = estimator.estimateMessages([message]).estimated_input_tokens;
  message.tool_calls[0].function.arguments = "中".repeat(100);
  assert.ok(estimator.estimateMessages([message]).estimated_input_tokens > before);
  const schemas = [{ type: "function", function: { name: "read", description: "a".repeat(4000) } }];
  const schemaBefore = estimator.estimateToolSchemas(schemas);
  schemas[0].function.description = "中".repeat(4000);
  assert.ok(estimator.estimateToolSchemas(schemas) > schemaBefore);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-schema-budget-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();
  await store.persistUserInput("hello");
  const manager = new ContextManager({ estimator });
  const context = await manager.buildMessagesAsync(store, { includeSkillCatalog: false, toolSchemas: schemas });
  assert.equal(estimator.estimateMessages(context.internal_messages, { toolSchemas: schemas }).over_hard_limit, true);
  assert.equal(context.decisions.auto_compact_token_limit_reached, true);
  const snapshot = buildContextSnapshot(context.internal_messages, context.stats, "turn", { estimator, toolSchemas: schemas });
  assert.equal(snapshot.estimated_total, context.stats.estimated_input_tokens);
  assert.equal(context.stats.tool_schema_tokens, estimator.estimateToolSchemas(schemas));
});


test("compactAsync pins real user requests from persisted metadata and excludes notifications and team deliveries", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-compact-pin-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();

  // Persist 4 real user requests interspersed with machine-injected user-role messages
  await store.persistMessage("user", "First oldest requirement that should be omitted beyond latest 3");
  await store.persistMessage("assistant", "Ack 1");
  await store.persistMessage("user", "请保持策略口径双边一致，不要改动实盘目录");
  await store.persistMessage("assistant", "Ack 2");
  await store.persistMessage(
    "user",
    "Delegated work settled: member-a finished report",
    { meta: { kind: "team_delivery" } },
  );
  await store.persistMessage("user", "第二步做回测与实盘对齐验证");
  await store.persistMessage("assistant", "Ack 3");
  await store.persistMessage(
    "user",
    "Continue active goal checkpoint",
    { meta: { kind: "goal_checkpoint" } },
  );
  await store.persistMessage("user", "第三步输出汇总表并附带风险提示");
  await store.persistMessage("assistant", "Ack 4");
  // Latest user-role messages are machine notifications (both tagged and legacy raw JSON) + team_delivery
  await store.persistMessage(
    "user",
    JSON.stringify({ runtime_notification: "task_completed", facts: [{ task_id: "legacy-1" }] }),
    { meta: { kind: "task_notification", event_ids: ["ev-legacy"] } },
  );
  await store.persistMessage(
    "user",
    `<runtime_notification kind="task_completed">\n${JSON.stringify({ runtime_notification: "task_completed", facts: [{ task_id: "tagged-2" }] })}\n</runtime_notification>`,
    { meta: { kind: "task_notification", event_ids: ["ev-tagged"] } },
  );
  await store.persistMessage(
    "user",
    "Delegated work settled: trailing noise receipt",
    { meta: { kind: "team_delivery" } },
  );

  const manager = new ContextManager();
  const built = await manager.buildMessagesAsync(store, { includeSkillCatalog: false });

  // Capture the LLM compact prompt and force fallback to deterministic_fallback
  let seenPromptMessages = null;
  const failingClient = {
    async create(messages) {
      seenPromptMessages = messages;
      throw new ProviderError("forced fallback for deterministic handoff verification");
    },
  };

  const compaction = new CompactionService();
  const record = await compaction.compactAsync(
    store,
    built.internal_messages,
    failingClient,
    { reason: "manual", phase: "manual", contextStats: { context_window_tokens: 32000 } },
  );

  // 1. Verify LLM compact prompt includes verbatim user-request requirement and runtime_notification exclusion
  assert.ok(Array.isArray(seenPromptMessages) && seenPromptMessages.length >= 2);
  assert.match(String(seenPromptMessages[0].content), /<runtime_notification>/);
  assert.match(String(seenPromptMessages[1].content), /User's original requests \(verbatim quotes/);

  // 2. Verify deterministic fallback handoff pins ONLY the latest 3 real user requests verbatim
  assert.equal(record.strategy, "deterministic_fallback");
  const handoff = String(record.handoff_message.content);
  assert.match(handoff, /latest 3 of 4; earlier omitted/);
  assert.match(handoff, /<user_request>\n请保持策略口径双边一致，不要改动实盘目录\n<\/user_request>/);
  assert.match(handoff, /<user_request>\n第二步做回测与实盘对齐验证\n<\/user_request>/);
  assert.match(handoff, /<user_request>\n第三步输出汇总表并附带风险提示\n<\/user_request>/);
  assert.doesNotMatch(handoff, /First oldest requirement/);
  assert.doesNotMatch(handoff, /runtime_notification/);
  assert.doesNotMatch(handoff, /Delegated work settled/);
  assert.doesNotMatch(handoff, /Continue active goal checkpoint/);
});

test("user_intent_anchor mounts on outbound model messages only, keeps internal_messages/snapshots/corpus clean, and never persists", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-intent-anchor-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();
  const manager = new ContextManager();
  await store.persistMessage("user", "真实用户诉求：保持策略口径双边一致，不要改动实盘目录");
  await store.persistMessage("assistant", "收到");
  await store.persistMessage(
    "user",
    "Delegated work settled:\n- ui · task t1 · delivered: 完成",
    { meta: { kind: "team_delivery" } },
  );

  const anchored = await manager.buildMessagesAsync(store, { deliveryWake: true });
  // Outbound model view (`messages`) carries the anchor appended after the delivery body.
  const lastModel = anchored.messages[anchored.messages.length - 1];
  assert.equal(lastModel.role, "user");
  assert.match(String(lastModel.content), /^Delegated work settled:/);
  assert.match(String(lastModel.content), /<user_intent_anchor kind="machine_context">[\s\S]*<\/user_intent_anchor>$/);
  assert.match(String(lastModel.content), /真实用户诉求：保持策略口径双边一致/);
  assert.match(String(lastModel.content), /Closing discipline: reconcile each point above/);
  assert.match(String(lastModel.content), /a member reporting done does not mean the goal is done/);
  assert.ok(String(lastModel.content).length < 1100, "anchor stays within the quote + closing-discipline budget");
  // Internal view (snapshots / compaction) must stay 100% free of the anchor.
  assert.ok(!JSON.stringify(anchored.internal_messages).includes("user_intent_anchor"));

  const plain = await manager.buildMessagesAsync(store);
  assert.ok(!JSON.stringify(plain.internal_messages).includes("user_intent_anchor"));
  assert.ok(!JSON.stringify(plain.messages).includes("user_intent_anchor"));

  // View-only: nothing reaches the persisted session.
  const reread = await store.getMessagesSlice({ includeInternal: true });
  assert.ok(!reread.some(m => String(m.content || "").includes("user_intent_anchor")));

  // Corpus + digest purity: internal_messages is identical with or without deliveryWake.
  const corpusBuilder = new CompactionService();
  const corpusAnchored = corpusBuilder.buildCompressionCorpus(anchored.internal_messages);
  const corpusPlain = corpusBuilder.buildCompressionCorpus(plain.internal_messages);
  assert.ok(!JSON.stringify(corpusAnchored).includes("user_intent_anchor"));
  assert.deepEqual(corpusAnchored, corpusPlain);

  // No delivery message in view -> nothing to mount even when the flag is set.
  const store2 = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions2"), workspaceRoot: tmp });
  await store2.initialize();
  await store2.persistMessage("user", "诉求A");
  const built2 = await manager.buildMessagesAsync(store2, { deliveryWake: true });
  assert.ok(!JSON.stringify(built2.messages).includes("user_intent_anchor"));
});

test("user_intent_anchor closing discipline keeps EN/ZH anchor bodies + budget + team_delivery metadata purity", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-intent-close-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const manager = new ContextManager();
  const build = async (sessionDir, quote) => {
    const store = new JsonlSessionStore({ sessionDir: path.join(tmp, sessionDir), workspaceRoot: tmp });
    await store.initialize();
    await store.persistMessage("user", quote);
    await store.persistMessage("user", "Delegated work settled:\n- ui · task t1 · delivered: 完成", { meta: { kind: "team_delivery" } });
    const built = await manager.buildMessagesAsync(store, { deliveryWake: true });
    const last = built.messages[built.messages.length - 1];
    return { built, last };
  };

  const zh = await build("zh", "用户诉求：不要跟我聊账本了，先完成 wh003 增强做 T 策略的目标");
  const zhBody = String(zh.last.content);
  assert.match(zhBody, /<user_intent_anchor kind="machine_context">[\s\S]*用户诉求：不要跟我聊账本了[\s\S]*<\/user_intent_anchor>$/);
  assert.match(zhBody, /Closing discipline: reconcile each point above against the delivered work/);
  assert.match(zhBody, /met \/ partial \/ blocked/);
  assert.match(zhBody, /a member reporting done does not mean the goal is done/);
  assert.match(zhBody, /keep working until the loop is closed/);
  assert.ok(zhBody.length < 1100, "ZH anchor + discipline stays within budget");

  const en = await build("en", "Keep the strategy wording consistent across both sides");
  const enBody = String(en.last.content);
  assert.match(enBody, /Keep the strategy wording consistent across both sides/);
  assert.match(enBody, /Closing discipline: reconcile each point above/);

  // The discipline block lives only inside the anchor tag; the delivery body prefix is untouched.
  const anchorStart = zhBody.indexOf("<user_intent_anchor");
  assert.ok(zhBody.slice(0, anchorStart).startsWith("Delegated work settled:"), "delivery body stays first");
  assert.ok(!zhBody.slice(0, anchorStart).includes("Closing discipline"), "no discipline text outside the anchor");
});

test("user_intent_anchor falls back to pinned user requests across llm_inline (EN/ZH) and deterministic_fallback handoffs", async t => {
  const cases = [
    {
      name: "llm_inline_en",
      strategy: "llm_inline",
      handoff:
        "# Handoff\n\n## User's original requests (verbatim)\n1. 「北向数据要换成可得的代理变量」\n2. 「给我做一个替换测试」\n\n## Current goal\n执行替换测试",
      expected: ["北向数据要换成可得的代理变量", "给我做一个替换测试"],
    },
    {
      name: "deterministic_fallback",
      strategy: "deterministic_fallback",
      handoff:
        "Context compacted.\nThis is a deterministic handoff generated from persisted session events.\n\nUser's original requests (verbatim):\n<user_request>\n请保持双边口径一致并输出对比表\n</user_request>\n\nLatest assistant message:\n收到",
      expected: ["请保持双边口径一致并输出对比表"],
    },
    {
      name: "llm_inline_zh",
      strategy: "llm_inline",
      handoff:
        "# 交接摘要\n\n## 用户原始请求（原文摘录）\n- 过滤只下载2026年之后的研报\n\n## 当前目标\n继续下载",
      expected: ["过滤只下载2026年之后的研报"],
    },
  ];

  for (const tc of cases) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), `rind-intent-fb-${tc.name}-`));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
    await store.initialize();
    const manager = new ContextManager();
    await store.persistMessage("user", "这条原始诉求会被压缩出窗口");
    await store.persistMessage("assistant", "ack");
    await store.persistMessage(
      "user",
      "Delegated work settled:\n- m · task t · delivered: done",
      { meta: { kind: "team_delivery" } },
    );
    await store.persistCompaction({
      strategy: tc.strategy,
      source: { message_start_index: 0, message_end_index_exclusive: 2 },
      handoff_message: { role: "assistant", content: tc.handoff },
      continuation_user_message: { role: "user", content: COMPACT_CONTINUATION_USER_CONTENT },
      usage: {},
    });

    const built = await manager.buildMessagesAsync(store, { deliveryWake: true });
    const last = built.messages[built.messages.length - 1];
    assert.match(String(last.content), /^Delegated work settled:/, tc.name);
    assert.match(String(last.content), /<user_intent_anchor kind="machine_context">/, tc.name);
    assert.ok(!String(last.content).includes("<user_request>"), `${tc.name} strips inner user_request shell`);
    for (const needle of tc.expected) {
      assert.ok(String(last.content).includes(needle), `${tc.name} includes ${needle}`);
    }
    assert.ok(!JSON.stringify(built.internal_messages).includes("user_intent_anchor"), `${tc.name} keeps internal_messages clean`);
  }
});

test("auto-compact default drops to 75% while explicit percent configuration still overrides", () => {
  const overrideBudget = new ContextBudget({ contextWindowTokens: 200, autoCompactTokenLimitPercent: 90 });
  assert.equal(overrideBudget.resolvedAutoCompactTokenLimitPercent(), 90);
  assert.equal(overrideBudget.resolvedAutoCompactTokenLimit(), 180);
  const overrideBudget75 = new ContextBudget({ contextWindowTokens: 200, autoCompactTokenLimitPercent: 75 });
  assert.equal(overrideBudget75.resolvedAutoCompactTokenLimit(), 150);
});

test("tool-output pruning folds oversized old tool outputs in the request view only, protecting recent 3 turns", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-prune-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();

  const bigOutput = seed => `output-${seed} head marker; ` + "z".repeat(3600) + ` tail marker ${seed}`;
  const persistTurn = async (index, oversized) => {
    await store.persistUserInput(`question ${index}`);
    if (!oversized) return;
    await store.persistMessage("assistant", "", {
      meta: { tool_calls: [{ id: `call_${index}`, name: "search_code", raw_args: '{"query":"x"}' }] },
    });
    const now = store.nowIso();
    await store.persistToolCall(
      `call_${index}`,
      "search_code",
      { query: "x" },
      '{"query":"x"}',
      now,
      now,
      bigOutput(index),
      bigOutput(index),
    );
    await store.persistMessage("tool", bigOutput(index), { toolCallId: `call_${index}`, toolName: "search_code" });
  };
  await persistTurn(1, true);
  await persistTurn(2, true);
  await persistTurn(3, true);
  await persistTurn(4, true);
  await store.persistUserInput("question 5 (latest)");

  const tightManager = new ContextManager({
    estimator: new ContextEstimator(new ContextBudget({ contextWindowTokens: 1000 })),
  });
  const built = await tightManager.buildMessagesAsync(store, { includeSkillCatalog: false });

  assert.equal(built.stats.tool_output_pruning?.applied, true);
  assert.equal(built.stats.tool_output_pruning.folded_messages, 2);
  assert.ok(built.stats.tool_output_pruning.chars_saved > 0);
  assert.equal(built.stats.tool_output_pruning.soft_threshold_tokens, 550);

  const byCallId = new Map(
    built.messages.filter(m => m.role === "tool").map(m => [String(m.tool_call_id), m]),
  );
  for (const callId of ["call_1", "call_2"]) {
    const folded = byCallId.get(callId);
    assert.ok(folded, `expected folded view for ${callId}`);
    assert.match(String(folded.content), /^\[tool output pruned for request budget\] tool=search_code /);
    assert.match(String(folded.content), new RegExp(`chars=${bigOutput(callId.slice(5)).length}`));
    assert.match(String(folded.content), new RegExp(`tool_call_id=${callId}`));
    assert.match(String(folded.content), /tool_calls\.jsonl/);
    assert.ok(String(folded.content).includes("output-" + callId.slice(5) + " head marker"));
    assert.equal(String(folded.content).includes(`tail marker ${callId.slice(5)}`), false);
    assert.ok(String(folded.content).length <= 500, "placeholder keeps only a short preview");
  }
  for (const callId of ["call_3", "call_4"]) {
    const verbatim = byCallId.get(callId);
    assert.ok(verbatim, `expected verbatim view for ${callId}`);
    assert.equal(String(verbatim.content), bigOutput(callId.slice(5)));
  }

  assert.equal(built.decisions.auto_compact_token_limit_reached, true, "decisions still computed from full estimate");
  assert.ok(
    validateModelMessageBoundary(built.messages).ok,
    "pruned request view keeps assistant/tool pairing intact",
  );

  const internalByCallId = new Map(
    built.internal_messages.filter(m => m.role === "tool").map(m => [String(m.tool_call_id), m]),
  );
  for (const callId of ["call_1", "call_2", "call_3", "call_4"]) {
    assert.equal(String(internalByCallId.get(callId).content), bigOutput(callId.slice(5)));
  }

  const persisted = await store.loadMessages();
  const persistedTools = persisted.filter(m => m.role === "tool");
  assert.equal(persistedTools.length, 4);
  for (const toolMessage of persistedTools) {
    assert.equal(
      String(toolMessage.content).length,
      bigOutput(String(toolMessage.tool_call_id).slice(5)).length,
      "persisted messages.jsonl keeps full tool outputs",
    );
  }

  const again = await tightManager.buildMessagesAsync(store, { includeSkillCatalog: false });
  assert.deepEqual(again.messages, built.messages, "pruning is deterministic between identical builds");

  const wideManager = new ContextManager();
  const wideBuilt = await wideManager.buildMessagesAsync(store, { includeSkillCatalog: false });
  assert.equal("tool_output_pruning" in wideBuilt.stats, false);
  const wideTools = wideBuilt.messages.filter(m => m.role === "tool");
  assert.equal(wideTools.length, 4);
  for (const toolMessage of wideTools) {
    assert.equal(String(toolMessage.content), bigOutput(String(toolMessage.tool_call_id).slice(5)));
  }
});

test("buildCompactPrompt requires the Active Truth & Superseded Artifacts section and keeps existing sections", () => {
  const [system, user] = buildCompactPrompt(JSON.stringify({ history: [], retained_recent_messages: [] }));
  assert.match(String(system.content), /Active Truth/);
  assert.match(String(system.content), /manifest/);
  assert.match(String(system.content), /authoritative files on disk/);
  assert.match(String(user.content), /## Active Truth & Superseded Artifacts/);
  assert.match(String(user.content), /"ACTIVE"/);
  assert.match(String(user.content), /"SUPERSEDED \/ DO NOT USE"/);
  assert.match(String(user.content), /falsified hypotheses/);
  assert.match(String(user.content), /User's original requests \(verbatim quotes/);
  assert.match(String(user.content), /Compression corpus JSON:/);
});

test("deterministic fallback handoff emits Active Truth & Superseded Artifacts from persisted tool calls", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-active-truth-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();

  await store.persistUserInput("produce the quarterly manifest");
  await store.persistMessage("assistant", "", {
    meta: {
      tool_calls: [
        { id: "w_call", name: "write_file", raw_args: '{"path":"/tmp/report/manifest.json"}' },
        { id: "e_call", name: "edit_file", raw_args: '{"path":"/tmp/report/STATE.md"}' },
      ],
    },
  });
  const now = store.nowIso();
  await store.persistToolCall(
    "w_call",
    "write_file",
    { path: "/tmp/report/manifest.json" },
    '{"path":"/tmp/report/manifest.json"}',
    now,
    now,
    "written",
    "written",
  );
  await store.persistToolCall(
    "e_call",
    "edit_file",
    { path: "/tmp/report/STATE.md" },
    '{"path":"/tmp/report/STATE.md"}',
    now,
    now,
    "edited",
    "edited",
  );
  await store.persistMessage("tool", "written", { toolCallId: "w_call", toolName: "write_file" });
  await store.persistMessage("tool", "edited", { toolCallId: "e_call", toolName: "edit_file" });
  await store.persistMessage("assistant", "Manifest written; state updated.");
  await store.persistUserInput("latest follow-up question");

  const built = await new ContextManager().buildMessagesAsync(store, { includeSkillCatalog: false });
  const failingClient = {
    async create() {
      throw new ProviderError("forced deterministic fallback");
    },
  };
  const record = await new CompactionService().compactAsync(store, built.internal_messages, failingClient, {
    reason: "manual",
    phase: "manual",
    contextStats: { context_window_tokens: 32000 },
  });
  assert.equal(record.strategy, "deterministic_fallback");
  const handoff = String(record.handoff_message.content);
  assert.match(handoff, /## Active Truth & Superseded Artifacts/);
  assert.match(handoff, /ACTIVE: files currently authoritative on disk/);
  assert.match(handoff, /- \/tmp\/report\/manifest\.json \(latest mutation: write_file\)/);
  assert.match(handoff, /- \/tmp\/report\/STATE\.md \(latest mutation: edit_file\)/);
  assert.match(handoff, /SUPERSEDED \/ DO NOT USE/);
  assert.match(handoff, /- versions of \/tmp\/report\/manifest\.json written before the latest write_file/);
  assert.doesNotMatch(handoff, /versions of \/tmp\/report\/STATE\.md/);
  assert.match(handoff, /<user_request>\nproduce the quarterly manifest\n<\/user_request>/);

  const noMutationRecord = await new CompactionService().compactAsync(
    store,
    [built.internal_messages[0]],
    failingClient,
    { reason: "manual", phase: "manual", contextStats: { context_window_tokens: 32000 } },
  );
  const plainHandoff = String(noMutationRecord.handoff_message.content);
  assert.match(plainHandoff, /## Active Truth & Superseded Artifacts/);
  assert.match(plainHandoff, /No authoritative file mutations were recorded in the compacted range/);
  assert.match(plainHandoff, /SUPERSEDED \/ DO NOT USE: None recorded\./);
});

test("tail-window preservation retains up to two recent turns and degrades to full fold safely", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-tail-window-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();

  const chunk = "u".repeat(2800);
  for (let turn = 1; turn <= 5; turn += 1) {
    await store.persistUserInput(`turn ${turn} question about ${chunk}`);
    await store.persistMessage("assistant", `turn ${turn} answer about ${chunk}`);
  }

  const contextManager = new ContextManager();
  const built = await contextManager.buildMessagesAsync(store, { includeSkillCatalog: false, includeIds: true });
  const rawCount = built.internal_messages.length;

  const service = new CompactionService();
  const record = await service.compactAsync(store, built.internal_messages, {
    async create() {
      return {
        content: "Tail-window handoff: early turns summarized.",
        tool_calls: [],
        usage: { input_tokens: 90, output_tokens: 30, cached_input_tokens: 0, reasoning_output_tokens: 0 },
        reasoning_content: null,
        finish_reason: "stop",
      };
    },
  }, {
    reason: "auto",
    phase: "mid_turn",
    contextStats: { context_window_tokens: 100000 },
  });

  const source = record.source;
  assert.equal(source.message_start_index, 0);
  const cut = source.message_end_index_exclusive;
  assert.ok(cut < rawCount, `expected partial fold, cut=${cut} rawCount=${rawCount}`);
  assert.equal(cut, rawCount - 4, "exactly the last two user->assistant turns stay verbatim");

  await store.persistCompaction(record);
  const rebuilt = await contextManager.buildMessagesAsync(store, { includeSkillCatalog: false });
  const validation = validateCompactHandoffBoundary(rebuilt.messages);
  assert.equal(validation.ok, true);
  const contents = rebuilt.messages.map(m => String(m.content || ""));
  assert.ok(contents.some(c => c.includes("Tail-window handoff: early turns summarized.")));
  assert.ok(contents.some(c => c.startsWith("turn 5 question")), "latest turn stays verbatim");
  assert.ok(contents.some(c => c.startsWith("turn 4 question")), "second-to-last turn stays verbatim");
  assert.equal(contents.some(c => c.startsWith("turn 1 question")), false, "old turns are compacted away");

  // Oversized latest unit (mid_turn-style) degrades smoothly to a full fold.
  const bigStore = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await bigStore.initialize();
  for (let turn = 1; turn <= 3; turn += 1) {
    await bigStore.persistUserInput(`small turn ${turn}`);
    await bigStore.persistMessage("assistant", `small answer ${turn}`);
  }
  await bigStore.persistUserInput("huge latest turn");
  await bigStore.persistMessage("assistant", "H".repeat(60000));
  const bigBuilt = await contextManager.buildMessagesAsync(bigStore, { includeSkillCatalog: false, includeIds: true });
  const bigRecord = await service.compactAsync(bigStore, bigBuilt.internal_messages, {
    async create() {
      return {
        content: "Full-fold handoff after oversized tail degradation.",
        tool_calls: [],
        usage: { input_tokens: 90, output_tokens: 30, cached_input_tokens: 0, reasoning_output_tokens: 0 },
        reasoning_content: null,
        finish_reason: "stop",
      };
    },
  }, {
    reason: "auto",
    phase: "mid_turn",
    contextStats: { context_window_tokens: 100000 },
  });
  assert.equal(bigRecord.source.message_end_index_exclusive, bigBuilt.internal_messages.length, "oversized tail full-folds");
  await bigStore.persistCompaction(bigRecord);
  const bigRebuilt = await contextManager.buildMessagesAsync(bigStore, { includeSkillCatalog: false });
  assert.equal(validateCompactHandoffBoundary(bigRebuilt.messages).ok, true);

  // Explicit keepRecentTokens: 0 (manual/overflow safety policy) full-folds too.
  const rawMessages = await store.loadMessages();
  const zeroFold = service.buildCompaction(rawMessages, { toolRecords: [], keepRecentTokens: 0 });
  assert.equal(zeroFold.source.message_end_index_exclusive, rawMessages.length);
});

test("pruning defers auto compaction: pressure decision is computed on the pruned request view", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-prune-defer-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const makeStore = async () => {
    const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
    await store.initialize();
    return store;
  };
  const persistToolTurn = async (store, index, contentChars) => {
    await store.persistUserInput(`question ${index}`);
    await store.persistMessage("assistant", "", {
      meta: { tool_calls: [{ id: `call_${index}`, name: "search_code", raw_args: '{"query":"x"}' }] },
    });
    const content = `out-${index}; ` + "w".repeat(contentChars);
    const now = store.nowIso();
    await store.persistToolCall(`call_${index}`, "search_code", { query: "x" }, '{"query":"x"}', now, now, content, content);
    await store.persistMessage("tool", "", { toolCallId: `call_${index}`, toolName: "search_code" });
    await store.persistMessage("assistant", `done ${index}`);
  };

  // Case 1: raw estimate is above the 75% limit, pruning pulls it below -> no auto compact.
  const smallStore = await makeStore();
  await persistToolTurn(smallStore, 1, 2800);
  await persistToolTurn(smallStore, 2, 2800);
  for (const index of [3, 4, 5]) {
    await smallStore.persistUserInput(`question ${index}`);
    await smallStore.persistMessage("assistant", `done ${index}`);
  }
  const manager = new ContextManager({
    estimator: new ContextEstimator(new ContextBudget({ contextWindowTokens: 1000 })),
  });
  const smallBuilt = await manager.buildMessagesAsync(smallStore, { includeSkillCatalog: false });

  assert.equal(smallBuilt.stats.tool_output_pruning?.applied, true);
  assert.equal(smallBuilt.stats.tool_output_pruning.folded_messages, 2);
  assert.ok(
    smallBuilt.stats.tool_output_pruning.raw_estimated_input_tokens >= 750,
    `raw estimate should exceed the 75% limit, got ${smallBuilt.stats.tool_output_pruning.raw_estimated_input_tokens}`,
  );
  assert.ok(
    smallBuilt.stats.tool_output_pruning.pruned_estimated_input_tokens < 750,
    `pruned estimate should drop below the limit, got ${smallBuilt.stats.tool_output_pruning.pruned_estimated_input_tokens}`,
  );
  assert.equal(smallBuilt.stats.estimated_input_tokens, smallBuilt.stats.tool_output_pruning.pruned_estimated_input_tokens);
  assert.equal(
    smallBuilt.decisions.auto_compact_token_limit_reached,
    false,
    "pruning must defer auto compaction when the pruned view is below the limit",
  );
  const internalTools = smallBuilt.internal_messages.filter(m => m.role === "tool");
  assert.equal(internalTools.length, 2);
  for (const toolMessage of internalTools) {
    assert.equal(String(toolMessage.content).length, 2800 + 7, "internal view keeps full outputs");
  }

  // Case 2: pruning still leaves the view at/above the limit (protected recent turns are large) -> compact fires.
  const bigStore = await makeStore();
  await persistToolTurn(bigStore, 1, 2800);
  for (const index of [3, 4]) {
    await persistToolTurn(bigStore, index, 2800);
  }
  await bigStore.persistUserInput("question 5 (latest)");
  await bigStore.persistMessage("assistant", "done 5");
  const bigBuilt = await manager.buildMessagesAsync(bigStore, { includeSkillCatalog: false });
  assert.equal(bigBuilt.stats.tool_output_pruning?.applied, true);
  assert.equal(bigBuilt.stats.tool_output_pruning.folded_messages, 1, "only the old-turn output folds");
  assert.ok(
    bigBuilt.stats.tool_output_pruning.pruned_estimated_input_tokens >= 750,
    `pruned estimate stays at/above the limit, got ${bigBuilt.stats.tool_output_pruning.pruned_estimated_input_tokens}`,
  );
  assert.equal(bigBuilt.decisions.auto_compact_token_limit_reached, true);
});

test("tail-window sizing splices tool-record model_content back into empty tool rows", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-tail-record-size-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const makeStore = async () => {
    const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
    await store.initialize();
    return store;
  };
  const persistHugeTurn = async (store, contentChars) => {
    await store.persistUserInput("huge latest turn");
    await store.persistMessage("assistant", "", {
      meta: { tool_calls: [{ id: "call_big", name: "search_code", raw_args: "{}" }] },
    });
    const content = "Q".repeat(contentChars);
    const now = store.nowIso();
    await store.persistToolCall("call_big", "search_code", {}, "{}", now, now, content, content);
    await store.persistMessage("tool", "", { toolCallId: "call_big", toolName: "search_code" });
    await store.persistMessage("assistant", "done");
  };
  const compact = async (store, client) => {
    const built = await new ContextManager().buildMessagesAsync(store, { includeSkillCatalog: false, includeIds: true });
    const rawCount = built.internal_messages.length;
    const record = await new CompactionService().compactAsync(store, built.internal_messages, client, {
      reason: "auto",
      phase: "mid_turn",
      contextStats: { context_window_tokens: 100000 },
    });
    return { record, rawCount };
  };
  const client = {
    async create() {
      return {
        content: "Handoff summary.",
        tool_calls: [],
        usage: { input_tokens: 90, output_tokens: 30, cached_input_tokens: 0, reasoning_output_tokens: 0 },
        reasoning_content: null,
        finish_reason: "stop",
      };
    },
  };

  // 150KB model_content in the latest turn -> ~43K estimated tokens > 12000 cap -> full fold.
  const bigStore = await makeStore();
  for (let turn = 1; turn <= 3; turn += 1) {
    await bigStore.persistUserInput(`small turn ${turn}`);
    await bigStore.persistMessage("assistant", `small answer ${turn}`);
  }
  await persistHugeTurn(bigStore, 150000);
  const bigResult = await compact(bigStore, client);
  assert.equal(
    bigResult.record.source.message_end_index_exclusive,
    bigResult.rawCount,
    "oversized tool output in the latest turn must trigger the full-fold fallback",
  );

  // Control: same shape with a small model_content keeps the tail window.
  const smallStore = await makeStore();
  for (let turn = 1; turn <= 3; turn += 1) {
    await smallStore.persistUserInput(`small turn ${turn}`);
    await smallStore.persistMessage("assistant", `small answer ${turn}`);
  }
  await persistHugeTurn(smallStore, 100);
  const smallResult = await compact(smallStore, client);
  assert.ok(
    smallResult.record.source.message_end_index_exclusive < smallResult.rawCount,
    "small tool outputs keep the tail window",
  );
});

test("manual and overflow compaction full-fold; only reason=auto keeps the tail window", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-reason-tail-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const client = {
    async create() {
      return {
        content: "Handoff summary.",
        tool_calls: [],
        usage: { input_tokens: 90, output_tokens: 30, cached_input_tokens: 0, reasoning_output_tokens: 0 },
        reasoning_content: null,
        finish_reason: "stop",
      };
    },
  };
  const service = new CompactionService();
  const cutFor = async reason => {
    // A fresh store per reason: compactAsync persists a compaction boundary,
    // which would otherwise change the raw message count for later calls.
    const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
    await store.initialize();
    const chunk = "u".repeat(2800);
    for (let turn = 1; turn <= 5; turn += 1) {
      await store.persistUserInput(`turn ${turn} question about ${chunk}`);
      await store.persistMessage("assistant", `turn ${turn} answer about ${chunk}`);
    }
    const built = await new ContextManager().buildMessagesAsync(store, {
      includeSkillCatalog: false,
      includeIds: true,
    });
    const record = await service.compactAsync(store, built.internal_messages, client, {
      reason,
      phase: reason === "auto" ? "mid_turn" : "manual",
      contextStats: { context_window_tokens: 100000 },
    });
    return { cut: record.source.message_end_index_exclusive, rawCount: built.internal_messages.length };
  };

  const manual = await cutFor("manual");
  assert.equal(manual.cut, manual.rawCount, "manual /compact must full-fold");
  const overflow = await cutFor("context_length_error");
  assert.equal(overflow.cut, overflow.rawCount, "overflow recovery must full-fold");
  const nonAuto = await cutFor("overflow_recovery");
  assert.equal(nonAuto.cut, nonAuto.rawCount, "any non-auto reason must full-fold");
  const auto = await cutFor("auto");
  assert.equal(auto.cut, auto.rawCount - 4, "auto keeps exactly the last two turns");
});
