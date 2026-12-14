import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentRuntime,
  CompactionService,
  ContextBudget,
  ContextEstimator,
  ContextManager,
  DefaultToolRegistry,
  JsonlSessionStore,
  MessageStreamParser,
  PLAN_GUARD_MAX_FIRES_PER_TURN,
  TaskJournal,
  TaskNotifications,
  ToolCallProcessor,
  ToolExecutor,
  ToolResultNormalizer,
  ToolSpec,
  TurnRunner,
  createPlanToolSpec,
  evaluatePlanGuard,
  INTERNAL_MESSAGE_KINDS,
  loadPlanIfExists,
} from "../dist/index.js";

class ScriptedChatClient {
  constructor(steps) {
    this.model = "scripted-model";
    this.steps = [...steps];
    this.seenMessages = [];
  }
  async create(messages) {
    this.seenMessages.push(messages);
    const step = this.steps.shift() || { content: "Summary handoff." };
    return {
      content: step.content || "",
      tool_calls: step.tool_calls || [],
      usage: { input_tokens: 100, output_tokens: 20, cached_tokens: 0, reasoning_tokens: 0 },
      reasoning_content: null,
      finish_reason: "stop",
    };
  }
  async *stream(messages) {
    this.seenMessages.push(messages);
    const step = this.steps.shift() || { content: "Summary handoff." };
    if (step.tool_calls) {
      for (const tc of step.tool_calls) {
        yield { kind: "tool_start", tool_call_id: tc.id, tool_name: tc.name };
        yield { kind: "tool_arguments_delta", tool_call_id: tc.id, tool_name: tc.name, arguments: tc.arguments };
        yield { kind: "tool_end", tool_call_id: tc.id, tool_name: tc.name };
      }
    }
    if (step.content) yield { kind: "text_delta", text: step.content };
    yield { kind: "usage", usage: { input_tokens: 80, output_tokens: 15, cached_tokens: 0, reasoning_tokens: 0 } };
    yield { kind: "done", finish_reason: "stop" };
  }
}

// Exact production wording of the inline close-out reminder (update_plan result).
const CLOSE_OUT_REMINDER =
  "Finish executable steps or cancel/clear deferred, cross-date, or user-waiting items before final delivery.";

function guardMessages(messages) {
  return messages.filter(
    m => m.role === "user" && String(m.content || "").startsWith("<runtime_notification") && String(m.content || "").includes('kind="plan_guard"'),
  );
}

function writePlanFile(sessionBase, plan) {
  fs.writeFileSync(
    path.join(sessionBase, "plan.json"),
    JSON.stringify({ schema_version: "2.0", plan }, null, 2) + "\n",
  );
}

function readPlanFile(sessionBase) {
  return JSON.parse(fs.readFileSync(path.join(sessionBase, "plan.json"), "utf8"));
}

function toolCall(id, name, args) {
  return { id, name, arguments: JSON.stringify(args) };
}

/** A tool call whose raw argument string is used verbatim (e.g. JSON cut off mid-stream). */
function rawToolCall(id, name, rawArguments) {
  return { id, name, arguments: rawArguments };
}

/** A scripted sampling round in which the model calls update_plan (optionally with prose). */
function planRound(id, plan, content = "") {
  return { tool_calls: [toolCall(id, "update_plan", { plan })], content };
}

/**
 * Reproduce the on-disk state of a turn interrupted between persisting the
 * assistant's tool call and executing it: the call is the tail assistant
 * message, no tool result exists, and the turn state is still "running".
 */
async function seedInterruptedTurn(h, turnId, calls) {
  await h.store.persistMessage("assistant", "", {
    meta: { tool_calls: calls.map(c => ({ id: c.id, name: c.name, raw_args: c.arguments })) },
  });
  await h.store.persistTurnState(turnId, "running");
}

async function resumeTurn(runtime) {
  const events = [];
  for await (const event of runtime.runTurn({ resume: true })) events.push(event);
  return events;
}

function toolResultFor(events, callId) {
  return events.find(e => e.type === "tool_result" && e.tool_call_id === callId) || null;
}

/** Tool results exactly as the model saw them, keyed by tool_call_id (last write wins). */
function modelToolResults(client) {
  const results = new Map();
  for (const request of client.seenMessages) {
    for (const message of request) {
      if (message.role === "tool" && message.tool_call_id) {
        results.set(String(message.tool_call_id), String(message.content || ""));
      }
    }
  }
  return results;
}

async function harness(t, steps, options = {}) {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rind-plan-guard-"));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const sessionsDir = path.join(tmp, "sessions");
  const store = new JsonlSessionStore({ sessionDir: sessionsDir, workspaceRoot: tmp });
  await store.initialize();
  const client = new ScriptedChatClient(steps);
  const contextManager = new ContextManager({
    estimator: new ContextEstimator(new ContextBudget()),
  });
  const registry = new DefaultToolRegistry([
    new ToolSpec({
      name: "echo_tool",
      description: "Echoes text",
      parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
      handler: async args => JSON.stringify({ ok: true, tool: "echo_tool", data: { echoed: args.msg } }),
    }),
    // The production plan tool bound to the real session store: plan.json is
    // written by the real writer and the close-out feedback in the model view
    // is the production message, not a test double.
    createPlanToolSpec(() => store.sessionBasePath),
    new ToolSpec({
      name: "delegate",
      description: "Delegates work to a team member",
      parameters: { type: "object", properties: {}, required: [] },
      handler: async () => JSON.stringify({ ok: true, tool: "delegate", data: { task_id: "team-task-1" } }),
    }),
    new ToolSpec({
      name: "ask_user_question",
      description: "Asks the user",
      parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] },
      handler: async () => JSON.stringify({ ok: true, tool: "ask_user_question", data: {} }),
    }),
  ]);
  const processor = new ToolCallProcessor({
    toolExecutor: new ToolExecutor(registry),
    toolResultNormalizer: new ToolResultNormalizer(),
  });
  // Real task journal when a test exercises the pending on_exit task rail.
  const journal = options.taskJournal ? new TaskJournal(sessionsDir) : null;
  const turnRunner = new TurnRunner({
    chatClient: client,
    toolProcessor: processor,
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager,
    compactionService: new CompactionService(),
    ...(journal ? { taskNotifications: new TaskNotifications(journal) } : {}),
  });
  const runtime = new AgentRuntime({
    turnRunner,
    sessionStore: store,
    goalEnabled: false,
  });
  return { store, client, runtime, journal };
}

async function runTurn(runtime, query) {
  const events = [];
  for await (const event of runtime.runTurn({ query })) events.push(event);
  return events;
}

/** Seed a live background task (notify=on_exit) in the real session task journal. */
function seedRunningOnExitTask(harnessInstance) {
  fs.writeFileSync(
    path.join(harnessInstance.store.sessionBasePath, "tasks.jsonl"),
    JSON.stringify({
      task_id: "task_bg_1",
      status: "running",
      notify: "on_exit",
      origin_tool_call_id: "tc_bg_1",
      worker_instance_id: harnessInstance.journal.worker_instance_id,
      committed: false,
      delivered: false,
    }) + "\n",
  );
}

const UNFINISHED_PLAN = [
  { step: "write the summary file", status: "completed" },
  { step: "verify the artifact", status: "in_progress" },
  { step: "report back", status: "pending" },
];
const CLOSED_OUT_PLAN = [
  { step: "write the summary file", status: "completed" },
  { step: "verify the artifact", status: "completed" },
  { step: "report back", status: "cancelled" },
];

/**
 * The two ways a model-issued update_plan is rejected by the real tool
 * pipeline: a well-formed call the tool refuses (ValidationError), and a call
 * whose argument JSON is truncated (ToolArgsJSONError, rejected before the
 * tool even runs). In both shapes plan.json is left exactly as it was.
 */
const REJECTED_PLAN_CALLS = [
  {
    label: "ValidationError",
    call: toolCall("tc_rejected_validation", "update_plan", { plan: [{ step: "x", status: "done" }] }),
    resultStatus: "failed",
    errorType: "ValidationError",
  },
  {
    label: "truncated JSON",
    call: rawToolCall("tc_rejected_truncated", "update_plan", '{"plan":[{"step":"verify the artifact","status":"in_pro'),
    resultStatus: "rejected",
    errorType: "ToolArgsJSONError",
  },
];

/**
 * A real first turn that leaves a legitimate, unfinished plan.json behind:
 * the real tool writes the plan, Plan-Guard fires its single reminder, and the
 * cap ends the turn with the plan still unfinished.
 */
const PRIOR_TURN_STEPS = [
  planRound("tc_plan_prev", UNFINISHED_PLAN, "Plan recorded."),
  { content: "Wrapping up early." }, // reminder fires
  { content: "Still wrapping up." }, // cap -> turn ends, plan still unfinished
];

async function guardsOf(h) {
  return guardMessages(await h.store.getMessagesSlice({ includeInternal: true }));
}

test("evaluatePlanGuard: applied-in-turn gate, cap of 1, rails pass, only pending/in_progress steps listed (top 5)", () => {
  const plan = [
    { step: "first", status: "completed" },
    { step: "  do this  ", status: "in_progress" },
    { step: "", status: "pending" },
    { step: "then that", status: "pending" },
    { step: "extra one", status: "pending" },
    { step: "dropped", status: "cancelled" },
  ];
  // An update_plan call that actually completed this turn.
  const base = {
    goalActive: false,
    unfinishedOnExitTasks: false,
    planUpdatedInTurn: true,
    turnToolNames: ["update_plan"],
    guardFiredCount: 0,
  };
  assert.deepEqual(
    evaluatePlanGuard({ ...base, plan }),
    ["do this", "then that", "extra one"],
    "unfinished steps only, whitespace trimmed, blanks dropped",
  );
  const many = Array.from({ length: 6 }, (_, i) => ({ step: `step ${i}`, status: "pending" }));
  assert.equal(evaluatePlanGuard({ ...base, plan: many }).length, 5, "top 5 only");

  // Cap: at most ONE reminder per turn.
  assert.equal(PLAN_GUARD_MAX_FIRES_PER_TURN, 1, "per-turn cap is a single reminder");
  assert.equal(evaluatePlanGuard({ ...base, plan, guardFiredCount: 1 }), null, "cap (1) blocks a second fire");
  assert.equal(evaluatePlanGuard({ ...base, plan, guardFiredCount: 2 }), null, "cap blocks any further fire");

  // Applied-in-turn gate: unless an update_plan call completed in this turn an
  // unfinished plan never fires, no matter what other tools ran (no cross-turn
  // zombies).
  for (const names of [[], ["bash"], ["bash", "read_file", "edit_file", "write_file"], new Set(["bash"])]) {
    assert.equal(
      evaluatePlanGuard({ ...base, plan, planUpdatedInTurn: false, turnToolNames: names }),
      null,
      `gate: ${[...names].join(",") || "(no tools)"}`,
    );
  }
  // Requested is not applied: the model issued update_plan but the call was
  // rejected/failed, so the plan.json on disk belongs to an earlier turn and
  // is never read as this turn's plan.
  for (const names of [["update_plan"], ["update_plan", "bash"], new Set(["bash", "update_plan"])]) {
    assert.equal(
      evaluatePlanGuard({ ...base, plan, planUpdatedInTurn: false, turnToolNames: names }),
      null,
      `rejected update_plan: ${[...names].join(",")}`,
    );
  }

  // Pass-through rails stay green even when update_plan applied in this turn.
  for (const names of [
    ["update_plan", "delegate"],
    ["update_plan", "ask_user_question"],
    ["delegate"],
    ["ask_user_question"],
    ["bash", "delegate"],
    ["bash", "delegate", "ask_user_question"],
  ]) {
    assert.equal(evaluatePlanGuard({ ...base, plan, turnToolNames: names }), null, `rail: ${names.join(",")}`);
  }
  assert.equal(evaluatePlanGuard({ ...base, plan, goalActive: true }), null, "active /goal defers");
  assert.equal(
    evaluatePlanGuard({ ...base, plan, unfinishedOnExitTasks: true }),
    null,
    "pending on_exit tasks defer",
  );
  assert.equal(evaluatePlanGuard({ ...base, plan: null }), null, "no plan file");
  assert.equal(
    evaluatePlanGuard({ ...base, plan: [{ step: "only", status: "completed" }] }),
    null,
    "fully done plan",
  );
  // Set input (integration shape) behaves like array input.
  assert.deepEqual(
    evaluatePlanGuard({ ...base, plan, turnToolNames: new Set(["bash", "update_plan"]) }),
    ["do this", "then that", "extra one"],
    "Set of tool names accepted",
  );
});

test("update_plan contract: description restricts plan to current-turn executable steps and the result carries close-out feedback (real tool, real plan.json)", async t => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rind-plan-tool-"));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
  await store.initialize();
  await store.persistUserInput("Do the work");

  const spec = createPlanToolSpec(() => store.sessionBasePath);

  // --- Tool description: the tightened contract.
  const description = spec.schema.function.description;
  assert.match(description, /strictly for steps that can be executed directly in the current turn/, "current-turn executable steps only");
  assert.match(description, /never put cross-date schedules/, "forbids cross-date schedules");
  assert.match(description, /future watchdogs or reminders/, "forbids future watchdogs/reminders");
  assert.match(description, /items that wait on the user or on an external reply/, "forbids user/external waiting items");
  assert.match(description, /report those in prose or keep them in an on-disk ledger/, "routes non-executable items to prose/ledgers");
  assert.match(description, /mark every step completed .* or cancelled .* or clear the plan with an empty array/, "close-out before final delivery");
  assert.match(description, /the result reports how many steps remain unfinished/, "result advertises the close-out feedback");
  // Long-standing semantics are retained verbatim in spirit.
  assert.match(description, /Every call must submit the complete list/);
  assert.match(description, /array order is both the display and the execution priority/);
  assert.match(description, /Stores control state only, not factual summaries/);
  assert.match(description, /at most one in_progress/);
  assert.match(description, /mark a step completed only after the work is done and verified/);
  assert.match(
    spec.schema.function.parameters.properties.plan.description,
    /pass an empty array to clear the current plan/,
  );

  // --- Schema (argument contract) is unchanged.
  assert.deepEqual(spec.schema.function.parameters, {
    type: "object",
    properties: {
      plan: {
        description: spec.schema.function.parameters.properties.plan.description,
        type: "array",
        items: {
          type: "object",
          properties: {
            step: { type: "string", minLength: 1 },
            status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
          },
          required: ["step", "status"],
          additionalProperties: false,
        },
      },
    },
    required: ["plan"],
  });

  const registry = new DefaultToolRegistry([spec]);
  const call = async plan => JSON.parse(await registry.callAsync("update_plan", { plan }));

  // --- Unfinished steps: concise count + reminder.
  const first = await call(UNFINISHED_PLAN);
  assert.equal(first.ok, true);
  assert.equal(first.tool, "update_plan");
  assert.equal(
    first.data,
    `Plan updated (1/3 completed; remaining: 1 in_progress, 1 pending). ${CLOSE_OUT_REMINDER}`,
  );
  assert.equal(typeof first.ts, "string");
  // plan.json on disk stays 100% backward-compatible (schema_version 2.0, same shape).
  assert.deepEqual(readPlanFile(store.sessionBasePath), { schema_version: "2.0", plan: UNFINISHED_PLAN });
  assert.deepEqual(loadPlanIfExists(store.sessionBasePath), UNFINISHED_PLAN);

  // Spec example shape: 2/4 completed with one in_progress and one pending.
  let payload = await call([
    { step: "a", status: "completed" },
    { step: "b", status: "completed" },
    { step: "c", status: "in_progress" },
    { step: "d", status: "pending" },
  ]);
  assert.equal(
    payload.data,
    `Plan updated (2/4 completed; remaining: 1 in_progress, 1 pending). ${CLOSE_OUT_REMINDER}`,
  );
  // Only non-empty remaining categories are listed; cancelled steps are counted when present.
  payload = await call([
    { step: "a", status: "pending" },
    { step: "b", status: "pending" },
  ]);
  assert.equal(payload.data, `Plan updated (0/2 completed; remaining: 2 pending). ${CLOSE_OUT_REMINDER}`);
  payload = await call([
    { step: "a", status: "in_progress" },
    { step: "b", status: "cancelled" },
    { step: "c", status: "pending" },
  ]);
  assert.equal(
    payload.data,
    `Plan updated (0/3 completed, 1 cancelled; remaining: 1 in_progress, 1 pending). ${CLOSE_OUT_REMINDER}`,
  );

  // --- All steps terminal: concise summary closing with "ready to deliver"
  // (spec example format; "e.g." only the counts vary).
  payload = await call([
    { step: "a", status: "completed" },
    { step: "b", status: "completed" },
    { step: "c", status: "completed" },
  ]);
  assert.equal(payload.data, "Plan updated (3/3 completed — ready to deliver).");
  assert.match(payload.data, /— ready to deliver\)\.$/, "terminal plan closes with the ready-to-deliver summary");
  payload = await call(CLOSED_OUT_PLAN);
  assert.equal(payload.data, "Plan updated (2/3 completed, 1 cancelled — ready to deliver).");
  payload = await call([{ step: "a", status: "cancelled" }]);
  assert.equal(payload.data, "Plan updated (0/1 completed, 1 cancelled — ready to deliver).");

  // --- Empty plan: cleared (spec-exact text).
  payload = await call([]);
  assert.equal(payload.data, "Plan cleared — ready to deliver.");
  assert.ok(payload.data.endsWith("ready to deliver."));
  assert.deepEqual(readPlanFile(store.sessionBasePath), { schema_version: "2.0", plan: [] });

  // --- Error path unchanged: an invalid plan is rejected and leaves the last good plan intact.
  await call(UNFINISHED_PLAN);
  payload = await call([{ step: "x", status: "done" }]);
  assert.equal(payload.ok, false);
  assert.equal(payload.tool, "update_plan");
  assert.equal(payload.error_type, "ValidationError");
  assert.equal(payload.data, undefined, "no close-out feedback on a rejected call");
  assert.deepEqual(loadPlanIfExists(store.sessionBasePath), UNFINISHED_PLAN);
});

test("plan_guard fires at most once for a plan updated in this turn with unfinished steps; the model closes it out through the real tool", async t => {
  const steps = [
    planRound("tc_plan_1", UNFINISHED_PLAN, "Plan recorded; continuing."),
    { content: "Wrapping up early." }, // quiet round -> the single reminder fires
    planRound("tc_plan_2", CLOSED_OUT_PLAN, "Closing the plan out."),
    { content: "Done." }, // quiet round -> plan is terminal -> turn ends silently
  ];
  const h = await harness(t, steps);
  const events = await runTurn(h.runtime, "Do the work");
  assert.ok(events.some(e => e.type === "turn_completed"), "turn completes");
  assert.equal(events.filter(e => e.type === "turn_failed").length, 0);

  assert.ok(INTERNAL_MESSAGE_KINDS.has("plan_guard"), "plan_guard is a registered internal kind (TUI/replay isolation)");
  const guards = guardMessages(await h.store.getMessagesSlice({ includeInternal: true }));
  assert.equal(guards.length, 1, "exactly one plan_guard reminder persisted (the close-out round made the plan terminal)");
  const guardText = String(guards[0].content);
  assert.match(guardText, /^<runtime_notification kind="plan_guard">/);
  assert.match(guardText, /the plan updated in this turn still has unfinished steps/);
  assert.match(guardText, /1\. verify the artifact/);
  assert.match(guardText, /2\. report back/);
  assert.doesNotMatch(guardText, /write the summary file/, "completed steps are not listed");
  // Anti-spam close-out rule.
  assert.match(guardText, /Close-out rule \(one reminder per turn\)/);
  assert.match(guardText, /already done, or is cross-date, waiting on an external reply, or waiting on a user decision/);
  assert.match(guardText, /call update_plan to mark it completed\/cancelled \(or clear the plan with \[\]\)/);
  assert.match(guardText, /finish with a brief acknowledgement/);
  assert.match(guardText, /Do NOT repeat reports already delivered to the user/);
  assert.match(guardText, /do NOT run pointless shell commands \(such as date\)/);
  assert.ok(guardText.endsWith("</runtime_notification>"));

  assert.equal(h.client.seenMessages.length, 4, "update_plan round, quiet round (guard), close-out round, quiet round (end)");

  // Inline close-out feedback reached the model BEFORE the quiet round: the first
  // update_plan result already reported the unfinished steps...
  const toolResults = modelToolResults(h.client);
  assert.match(
    toolResults.get("tc_plan_1"),
    /Plan updated \(1\/3 completed; remaining: 1 in_progress, 1 pending\)\. /,
    "unfinished count visible in the first tool result",
  );
  assert.ok(toolResults.get("tc_plan_1").includes(CLOSE_OUT_REMINDER), "reminder visible in the first tool result");
  // ...and the close-out call reported readiness.
  assert.match(toolResults.get("tc_plan_2"), /Plan updated \(2\/3 completed, 1 cancelled — ready to deliver\)\./);

  // The reminder itself reached the model view.
  assert.ok(
    h.client.seenMessages.some(messages => messages.some(m => String(m.content || "").includes("plan_guard"))),
    "reminder reached the model view",
  );
  // The plan on disk is the closed-out version.
  assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), CLOSED_OUT_PLAN);

  // Public (non-internal) view stays clean.
  const publicView = await h.store.getMessagesSlice();
  assert.ok(!publicView.some(m => String(m.content || "").includes("plan_guard")), "internal-only kind hidden from public view");
  // No user-facing event carries the guard text.
  assert.ok(!JSON.stringify(events).includes("Plan-Guard"), "guard text never leaks into turn events");
});

test("plan_guard caps at one reminder per turn when the model keeps ending with an unfinished plan", async t => {
  const steps = [
    planRound("tc_cap_plan", [{ step: "never finished", status: "pending" }], "Plan recorded."),
    { content: "Wrapping up early." }, // -> reminder fires
    { content: "Still wrapping up." }, // -> cap reached, turn ends
    { content: "Should never be sampled." },
    { content: "Should never be sampled either." },
  ];
  const h = await harness(t, steps);
  const events = await runTurn(h.runtime, "Do the work");
  assert.ok(events.some(e => e.type === "turn_completed"), "capped turn still ends");
  assert.equal(h.client.seenMessages.length, 3, "three sampling rounds: plan round, fire, cap -> end (no second reminder)");
  const guards = guardMessages(await h.store.getMessagesSlice({ includeInternal: true }));
  assert.equal(guards.length, 1, "hard cap of 1 reminder, no infinite loop");
  assert.deepEqual(readPlanFile(h.store.sessionBasePath), {
    schema_version: "2.0",
    plan: [{ step: "never finished", status: "pending" }],
  });
});

test("plan_guard never fires on a stale plan.json from a prior turn when update_plan was not called in the current turn", async t => {
  // A — A leftover plan (written moments ago, i.e. "fresh" by mtime) plus internal
  // notifications around it: the turn never calls update_plan, so nothing fires.
  {
    const h = await harness(t, [{ content: "Straight reply." }]);
    await h.store.persistUserInput("Do the work");
    writePlanFile(h.store.sessionBasePath, UNFINISHED_PLAN);
    await h.store.persistMessage("user", "## $skill-body\nDeploy checklist markdown...", { meta: { kind: "skill_snapshot" } });
    await h.store.persistMessage("user", "Delegated work settled: member-a report", { meta: { kind: "team_delivery" } });
    const events = await runTurn(h.runtime, "Follow-up that ignores the old plan");
    assert.ok(events.some(e => e.type === "turn_completed"), "turn completes");
    assert.equal(h.client.seenMessages.length, 1, "no update_plan in this turn -> single round, guard silent");
    assert.deepEqual(guardMessages(await h.store.getMessagesSlice({ includeInternal: true })), []);
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN, "the guard never rewrites plans");
  }

  // B — Cross-turn zombie: turn 1 updates the plan and gets its single reminder;
  // turn 2 never calls update_plan, so the still-unfinished, freshly written
  // plan stays silent even though it is only one user turn old.
  {
    const h = await harness(t, [
      planRound("tc_zombie_plan", UNFINISHED_PLAN, "Plan recorded."),
      { content: "Wrapping up early." }, // turn 1: reminder fires
      { content: "Fallback close-out." }, // turn 1: cap -> end
      { content: "New turn, unrelated request." }, // turn 2
    ]);
    await h.store.persistUserInput("first request");
    const first = await runTurn(h.runtime, "first request");
    assert.ok(first.some(e => e.type === "turn_completed"));
    assert.equal(h.client.seenMessages.length, 3, "turn 1: plan round, reminder, cap");
    assert.equal(guardMessages(await h.store.getMessagesSlice({ includeInternal: true })).length, 1, "turn 1: one reminder");
    const second = await runTurn(h.runtime, "second request");
    assert.ok(second.some(e => e.type === "turn_completed"), "turn 2 completes");
    assert.equal(h.client.seenMessages.length, 4, "turn 2: single round, the leftover plan never fires");
    assert.equal(
      guardMessages(await h.store.getMessagesSlice({ includeInternal: true })).length,
      1,
      "still exactly the turn-1 reminder on disk",
    );
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN, "turn 2 left the stale plan untouched");
  }
});

test("plan_guard never resurrects a prior-turn plan.json when this turn's update_plan is rejected (ValidationError, truncated JSON)", async t => {
  for (const rejected of REJECTED_PLAN_CALLS) {
    const h = await harness(t, [
      ...PRIOR_TURN_STEPS,
      // Turn 2: the model tries to update the plan and the real pipeline rejects the call...
      { tool_calls: [rejected.call], content: "Trying to update the plan." },
      { content: "Done anyway." }, // quiet round -> the prior-turn plan must stay silent
      { content: "Should never be sampled." },
    ]);
    const first = await runTurn(h.runtime, "first request");
    assert.ok(first.some(e => e.type === "turn_completed"), `${rejected.label}: turn 1 completes`);
    assert.equal((await guardsOf(h)).length, 1, `${rejected.label}: turn 1 — the legitimately updated plan got its single reminder`);
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN, `${rejected.label}: legit unfinished plan on disk`);

    const second = await runTurn(h.runtime, "second request");
    assert.ok(second.some(e => e.type === "turn_completed"), `${rejected.label}: turn 2 completes`);
    assert.equal(second.filter(e => e.type === "turn_failed").length, 0);
    // The call really was rejected...
    const result = toolResultFor(second, rejected.call.id);
    assert.equal(result?.status, rejected.resultStatus, `${rejected.label}: tool_result status`);
    assert.equal(result?.error_type, rejected.errorType, `${rejected.label}: tool_result error_type`);
    assert.match(
      modelToolResults(h.client).get(rejected.call.id),
      new RegExp(`"error_type": "${rejected.errorType}"`),
      `${rejected.label}: the model saw the rejection`,
    );
    // ...so plan.json is still the prior turn's, untouched.
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN, `${rejected.label}: rejected call left plan.json alone`);
    // Plan-Guard must not read that leftover as this turn's plan.
    const guards = await guardsOf(h);
    assert.equal(guards.length, 1, `${rejected.label}: a rejected update_plan never resurrects the prior-turn plan`);
    assert.ok(!JSON.stringify(second).includes("Plan-Guard"), `${rejected.label}: no guard text in turn 2 events`);
    assert.equal(h.client.seenMessages.length, 5, `${rejected.label}: turn 2 — plan round, single quiet round, guard silent`);
  }
});

test("plan_guard on resume: a pending update_plan that completes fires once; a rejected one never resurrects the prior-turn plan", async t => {
  // A — The interrupted turn's pending update_plan completes on resume. It is
  // this turn's plan, so the single reminder fires exactly as in the normal path.
  {
    const h = await harness(t, [
      { content: "Wrapping up early." }, // quiet round after the resumed call -> reminder fires
      { content: "Fallback close-out." }, // cap -> turn ends
      { content: "Should never be sampled." },
    ]);
    await h.store.persistUserInput("first request");
    await seedInterruptedTurn(h, "turn_interrupted_ok", [toolCall("tc_pending_ok", "update_plan", { plan: UNFINISHED_PLAN })]);
    assert.equal(fs.existsSync(path.join(h.store.sessionBasePath, "plan.json")), false, "the interrupted call never ran");

    const events = await resumeTurn(h.runtime);
    assert.ok(events.some(e => e.type === "turn_completed"), "resumed turn completes");
    assert.equal(toolResultFor(events, "tc_pending_ok")?.status, "completed", "the pending call completed on resume");
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN, "plan.json written by the resumed call");

    const guards = await guardsOf(h);
    assert.equal(guards.length, 1, "the resumed plan is this turn's plan -> exactly one reminder");
    assert.match(String(guards[0].content), /1\. verify the artifact/);
    assert.equal(h.client.seenMessages.length, 2, "quiet round (reminder), capped quiet round -> end");
  }

  // B — The pending update_plan is rejected on resume while a prior-turn plan
  // is on disk: the rejection must not turn that leftover into a reminder.
  for (const rejected of REJECTED_PLAN_CALLS) {
    const h = await harness(t, [
      ...PRIOR_TURN_STEPS,
      { content: "Done anyway." }, // quiet round after the resumed call -> guard must stay silent
      { content: "Should never be sampled." },
    ]);
    await runTurn(h.runtime, "first request");
    assert.equal((await guardsOf(h)).length, 1, `${rejected.label}: turn 1 — one reminder`);
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN);

    // Turn 2 is interrupted before its (invalid) update_plan executes.
    await h.store.persistUserInput("second request");
    await seedInterruptedTurn(h, "turn_interrupted_bad", [rejected.call]);
    const sampledBefore = h.client.seenMessages.length;

    const events = await resumeTurn(h.runtime);
    assert.ok(events.some(e => e.type === "turn_completed"), `${rejected.label}: resumed turn completes`);
    assert.equal(toolResultFor(events, rejected.call.id)?.status, rejected.resultStatus, `${rejected.label}: pending call rejected on resume`);
    assert.deepEqual(loadPlanIfExists(h.store.sessionBasePath), UNFINISHED_PLAN, `${rejected.label}: prior-turn plan untouched`);
    assert.equal(
      (await guardsOf(h)).length,
      1,
      `${rejected.label}: still only turn 1's reminder — the resumed rejection never resurrects the plan`,
    );
    assert.equal(
      h.client.seenMessages.length,
      sampledBefore + 1,
      `${rejected.label}: resumed turn — single quiet round, guard silent`,
    );
  }
});

test("plan_guard stays silent on plan-state rails when update_plan ran in this turn: rejected call (no plan), completed, cleared, corrupt plan file", async t => {
  // Rejected update_plan -> nothing on disk -> silent.
  {
    const h = await harness(t, [
      planRound("tc_rejected", [{ step: "x", status: "done" }], "Trying to record a plan."),
      { content: "Done anyway." },
    ]);
    const events = await runTurn(h.runtime, "Do the work");
    assert.ok(events.some(e => e.type === "turn_completed"), "a rejected update_plan does not fail the turn");
    assert.equal(fs.existsSync(path.join(h.store.sessionBasePath, "plan.json")), false, "rejected call wrote no plan");
    assert.match(modelToolResults(h.client).get("tc_rejected"), /"error_type": "ValidationError"/);
    assert.equal(h.client.seenMessages.length, 2, "no plan file -> single quiet round, guard silent");
    assert.deepEqual(guardMessages(await h.store.getMessagesSlice({ includeInternal: true })), []);
  }

  // All steps completed in this turn -> silent.
  {
    const h = await harness(t, [
      planRound("tc_completed", [
        { step: "a", status: "completed" },
        { step: "b", status: "completed" },
      ]),
      { content: "All done." },
    ]);
    const events = await runTurn(h.runtime, "Do the work");
    assert.ok(events.some(e => e.type === "turn_completed"));
    assert.equal(h.client.seenMessages.length, 2, "completed plan -> single quiet round, guard silent");
    assert.deepEqual(guardMessages(await h.store.getMessagesSlice({ includeInternal: true })), []);
  }

  // Plan cleared in this turn -> silent.
  {
    const h = await harness(t, [planRound("tc_cleared", []), { content: "Nothing left." }]);
    await runTurn(h.runtime, "Do the work");
    assert.equal(h.client.seenMessages.length, 2, "cleared plan -> single quiet round, guard silent");
    assert.deepEqual(guardMessages(await h.store.getMessagesSlice({ includeInternal: true })), []);
    assert.match(modelToolResults(h.client).get("tc_cleared"), /Plan cleared — ready to deliver\./);
  }

  // Corrupt plan file that a rejected update_plan could not replace -> silent, turn still completes.
  {
    const h = await harness(t, [
      planRound("tc_corrupt", [{ step: "x", status: "done" }], "Trying to record a plan."),
      { content: "Done anyway." },
    ]);
    await h.store.persistUserInput("Do the work");
    fs.writeFileSync(path.join(h.store.sessionBasePath, "plan.json"), "{ not json");
    const events = await runTurn(h.runtime, "Do the work");
    assert.ok(events.some(e => e.type === "turn_completed"), "corrupt plan does not fail the turn");
    assert.equal(events.filter(e => e.type === "turn_failed").length, 0);
    assert.equal(fs.readFileSync(path.join(h.store.sessionBasePath, "plan.json"), "utf8"), "{ not json", "corrupt file left as is");
    assert.equal(h.client.seenMessages.length, 2, "corrupt plan treated as absent -> single quiet round, guard silent");
    assert.deepEqual(guardMessages(await h.store.getMessagesSlice({ includeInternal: true })), []);
  }
});

test("plan_guard pass-through rails stay green with update_plan in the turn: delegate, ask_user_question, /goal, pending on_exit tasks", async t => {
  const planThenQuiet = [
    planRound("tc_rail_plan", UNFINISHED_PLAN, "Plan recorded."),
    { content: "Wrapping up early." },
  ];
  const collect = async h => guardMessages(await h.store.getMessagesSlice({ includeInternal: true }));

  // Control: no rail active -> exactly one reminder, then the turn ends.
  {
    const h = await harness(t, [...planThenQuiet, { content: "Fallback close-out." }]);
    await runTurn(h.runtime, "Do the work");
    assert.equal((await collect(h)).length, 1, "control: the same fixture fires once when no rail applies");
    assert.equal(h.client.seenMessages.length, 3);
  }

  // ask_user_question rail: the turn is about to hand the floor to the user.
  {
    const h = await harness(t, [
      planRound("tc_rail_plan", UNFINISHED_PLAN, "Plan recorded."),
      {
        tool_calls: [
          toolCall("tc_ask", "ask_user_question", {
            questions: [{ header: "Scope", question: "Which scope do you want?", options: null }],
          }),
        ],
        content: "Need a decision.",
      },
      { content: "Fallback close-out." },
    ]);
    const events = await runTurn(h.runtime, "Do the work");
    assert.ok(events.some(e => e.type === "user_question_requested"), "the question was raised");
    assert.ok(events.some(e => e.type === "turn_completed"));
    assert.equal(h.client.seenMessages.length, 3, "plan round, question round, quiet round -> guard silent");
    assert.deepEqual(await collect(h), [], "ask_user_question passes through without a reminder");
  }

  // delegate rail: delegated work owns the continuation.
  {
    const h = await harness(t, [
      planRound("tc_rail_plan", UNFINISHED_PLAN, "Plan recorded."),
      { tool_calls: [toolCall("tc_delegate", "delegate", { member: "worker-a", task: "verify" })], content: "Delegating." },
      { content: "Fallback close-out." },
    ]);
    await runTurn(h.runtime, "Do the work");
    assert.equal(h.client.seenMessages.length, 3, "plan round, delegate round, quiet round -> guard silent");
    assert.deepEqual(await collect(h), [], "delegate passes through without a reminder");
  }

  // /goal rail: any non-complete goal defers Plan-Guard to the goal machinery.
  for (const status of [null, "active", "paused", "blocked"]) {
    const h = await harness(t, planThenQuiet);
    await h.store.persistUserInput("Do the work"); // goals need a persisted session
    if (status) {
      await h.store.setGoal("Ship the release");
      await h.store.setGoalStatus(status);
    }
    const events = await runTurn(h.runtime, "Do the work");
    assert.ok(events.some(e => e.type === "turn_completed"), `goal ${status}: turn completes`);
    const guards = await collect(h);
    if (status === null) {
      // plan round, quiet round (reminder fires), capped quiet round -> turn ends
      assert.equal(h.client.seenMessages.length, 3, "goal control (no goal): guard fires, then the turn ends");
      assert.equal(guards.length, 1, "goal control (no goal): guard fired once");
    } else {
      // Defer means the turn simply ends after the quiet round: no reminder, no extra sampling.
      assert.equal(h.client.seenMessages.length, 2, `goal ${status}: guard deferred, turn ends quietly`);
      assert.deepEqual(guards, [], `goal ${status}: no reminder persisted`);
    }
  }

  // Pending on_exit task rail (real task journal): a live background task owns
  // the wake-up, so the guard stays silent; the same fixture without the task fires.
  {
    const withTask = await harness(t, planThenQuiet, { taskJournal: true });
    await withTask.store.persistUserInput("Do the work");
    seedRunningOnExitTask(withTask);
    // The seeded task is what the guard reads back from the real journal: live and on_exit.
    const relevant = Object.values(await withTask.journal.relevant(withTask.store.sessionId));
    assert.equal(relevant.length, 1);
    assert.equal(relevant[0].status, "running");
    assert.equal(relevant[0].notify, "on_exit");
    await runTurn(withTask.runtime, "Do the work");
    assert.equal(withTask.client.seenMessages.length, 2, "pending on_exit task: guard deferred, turn ends after the quiet round");
    assert.deepEqual(await collect(withTask), [], "pending on_exit task: no reminder persisted");

    const journalOnly = await harness(t, [...planThenQuiet, { content: "Fallback close-out." }], { taskJournal: true });
    await runTurn(journalOnly.runtime, "Do the work");
    assert.equal(journalOnly.client.seenMessages.length, 3, "task journal without pending tasks: reminder fires, then the turn ends");
    assert.equal((await collect(journalOnly)).length, 1, "task journal without pending tasks: guard fired once");
  }
});
