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
  ToolCallProcessor,
  ToolExecutor,
  ToolResultNormalizer,
  ToolSpec,
  TurnRunner,
  evaluatePlanGuard,
  INTERNAL_MESSAGE_KINDS,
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

// Deterministically position plan.json's mtime. fs mtimes on this host trail
// Date.now() by ~0.3-2.3ms, which makes millisecond-adjacent "persisted before
// vs after the plan" orderings flaky; an explicit utimes timestamp is the only
// stable ordering. Pass an absolute epoch-ms timestamp (e.g. Date.now() + 5000
// to place the plan in the future, so earlier fixture messages predate it).
function datePlanFile(sessionBase, atMs) {
  const at = new Date(atMs);
  fs.utimesSync(path.join(sessionBase, "plan.json"), at, at);
}

async function harness(t, steps, options = {}) {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rind-plan-guard-"));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: tmp });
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
    new ToolSpec({
      name: "update_plan",
      description: "Maintains the session plan",
      parameters: { type: "object", properties: { plan: { type: "array" } }, required: ["plan"] },
      handler: async args => {
        writePlanFile(store.sessionBasePath, args.plan);
        return JSON.stringify({ ok: true });
      },
    }),
  ]);
  const processor = new ToolCallProcessor({
    toolExecutor: new ToolExecutor(registry),
    toolResultNormalizer: new ToolResultNormalizer(),
  });
  const turnRunner = new TurnRunner({
    chatClient: client,
    toolProcessor: processor,
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager,
    compactionService: new CompactionService(),
    ...options,
  });
  const runtime = new AgentRuntime({
    turnRunner,
    sessionStore: store,
    goalEnabled: false,
  });
  return { store, client, runtime };
}

test("evaluatePlanGuard: caps fires, rails pass, only pending/in_progress steps listed (top 5)", () => {
  const plan = [
    { step: "first", status: "completed" },
    { step: "  do this  ", status: "in_progress" },
    { step: "", status: "pending" },
    { step: "then that", status: "pending" },
    { step: "extra one", status: "pending" },
    { step: "dropped", status: "cancelled" },
  ];
  const base = { goalActive: false, unfinishedOnExitTasks: false, guardFiredCount: 0 };
  assert.deepEqual(
    evaluatePlanGuard({ ...base, plan, turnToolNames: ["update_plan"] }),
    ["do this", "then that", "extra one"],
    "unfinished steps only, whitespace trimmed, blanks dropped",
  );
  const many = Array.from({ length: 6 }, (_, i) => ({ step: `step ${i}`, status: "pending" }));
  assert.equal(evaluatePlanGuard({ ...base, plan: many, turnToolNames: [] }).length, 5, "top 5 only");
  assert.equal(evaluatePlanGuard({ ...base, plan, turnToolNames: [], guardFiredCount: 2 }), null, "cap (default 2) blocks firing");
  for (const names of [["delegate"], ["ask_user_question"], ["bash", "delegate"]]) {
    assert.equal(evaluatePlanGuard({ ...base, plan, turnToolNames: names }), null, `rail: ${names.join(",")}`);
  }
  assert.equal(evaluatePlanGuard({ ...base, plan, turnToolNames: [], goalActive: true }), null, "active /goal defers");
  assert.equal(
    evaluatePlanGuard({ ...base, plan, turnToolNames: [], unfinishedOnExitTasks: true }),
    null,
    "pending on_exit tasks defer",
  );
  assert.equal(evaluatePlanGuard({ ...base, plan: null, turnToolNames: [] }), null, "no plan file");
  assert.equal(
    evaluatePlanGuard({ ...base, plan: [{ step: "only", status: "completed" }], turnToolNames: [] }),
    null,
    "fully done plan",
  );
  // Set input (integration shape) behaves like array input.
  assert.deepEqual(
    evaluatePlanGuard({ ...base, plan, turnToolNames: new Set(["bash"]) }),
    ["do this", "then that", "extra one"],
    "Set of tool names accepted",
  );
});

test("plan_guard fires once for an unfinished plan; the model can close it out by completing the plan", async t => {
  const steps = [
    { content: "Planning to wrap up." },
    {
      tool_calls: [
        {
          id: "tc_1",
          name: "update_plan",
          arguments: JSON.stringify({
            plan: [
              { step: "write the summary file", status: "completed" },
              { step: "verify the artifact", status: "completed" },
            ],
          }),
        },
      ],
      content: "Steps finished and verified.",
    },
  ];
  const { store, client, runtime } = await harness(t, steps);
  await store.persistUserInput("Do the work", { content: "Do the work" });
  writePlanFile(store.sessionBasePath, [
    { step: "write the summary file", status: "in_progress" },
    { step: "verify the artifact", status: "pending" },
  ]);
  datePlanFile(store.sessionBasePath, Date.now() + 5000);
  const events = [];
  for await (const event of runtime.runTurn({ query: "Do the work" })) events.push(event);
  assert.ok(events.some(e => e.type === "turn_completed"), "turn completes");
  assert.equal(events.filter(e => e.type === "turn_failed").length, 0);

  assert.ok(INTERNAL_MESSAGE_KINDS.has("plan_guard"), "plan_guard is a registered internal kind (TUI/replay isolation)");
  const persisted = await store.getMessagesSlice({ includeInternal: true });
  const guards = guardMessages(persisted);
  assert.equal(guards.length, 1, "exactly one plan_guard reminder persisted (round 2 completed the plan)");
  assert.match(String(guards[0].content), /1\. write the summary file/);
  assert.match(String(guards[0].content), /2\. verify the artifact/);
  assert.match(String(guards[0].content), /Close-out rule/);
  assert.match(String(guards[0].content), /^<runtime_notification/);
  assert.equal(client.seenMessages.length, 3, "round 2 is the update_plan iteration (guard only evaluates no-tool-call rounds); plan now complete -> turn ends");
  assert.ok(
    client.seenMessages.some(messages => messages.some(m => String(m.content || "").includes("plan_guard"))),
    "reminder reached the model view",
  );
  // Public (non-internal) view stays clean.
  const publicView = await store.getMessagesSlice();
  assert.ok(!publicView.some(m => String(m.content || "").includes("plan_guard")), "internal-only kind hidden from public view");
  // No user-facing event carries the guard text.
  assert.ok(!JSON.stringify(events).includes("Plan-Guard"), "guard text never leaks into turn events");
});

test("plan_guard caps at two reminders when the model keeps ending with an unfinished plan", async t => {
  const steps = [
    { content: "Wrapping up early." },
    { content: "Still wrapping up." },
    { content: "Fallback close-out." },
  ];
  const { store, client, runtime } = await harness(t, steps);
  await store.persistUserInput("Do the work", { content: "Do the work" });
  writePlanFile(store.sessionBasePath, [{ step: "never finished", status: "pending" }]);
  datePlanFile(store.sessionBasePath, Date.now() + 5000);
  const events = [];
  for await (const event of runtime.runTurn({ query: "Do the work" })) events.push(event);
  assert.ok(events.some(e => e.type === "turn_completed"), "capped turn still ends");
  assert.equal(client.seenMessages.length, 3, "three sampling rounds: fire, fire, cap -> end");
  const guards = guardMessages(await store.getMessagesSlice({ includeInternal: true }));
  assert.equal(guards.length, 2, "hard cap of 2 reminders, no infinite loop");
});

test("plan_guard stays silent: no plan, completed plan, or corrupt plan file (single sampling round each)", async t => {
  const mk = () => harness(t, [{ content: "Straight reply." }]);

  const none = await mk();
  await none.store.persistUserInput("hi", { content: "hi" });
  for await (const _ of none.runtime.runTurn({ query: "hi" })) void _;
  assert.equal(none.client.seenMessages.length, 1, "no plan -> single round");
  assert.deepEqual(guardMessages(await none.store.getMessagesSlice({ includeInternal: true })), []);

  const done = await mk();
  await done.store.persistUserInput("hi", { content: "hi" });
  writePlanFile(done.store.sessionBasePath, [{ step: "all done", status: "completed" }]);
  for await (const _ of done.runtime.runTurn({ query: "hi" })) void _;
  assert.equal(done.client.seenMessages.length, 1, "completed plan -> single round");

  const corrupt = await mk();
  await corrupt.store.persistUserInput("hi", { content: "hi" });
  fs.writeFileSync(path.join(corrupt.store.sessionBasePath, "plan.json"), "{ not json");
  const corruptEvents = [];
  for await (const event of corrupt.runtime.runTurn({ query: "hi" })) corruptEvents.push(event);
  assert.ok(corruptEvents.some(e => e.type === "turn_completed"), "corrupt plan does not fail the turn");
  assert.equal(corrupt.client.seenMessages.length, 1, "corrupt plan treated as absent -> single round");
});


test("evaluatePlanGuard uses turn-based freshness (immune to long background tasks, skips stale old plans)", () => {
  const plan = [{ step: "Finish integration", status: "in_progress" }];
  // 0 real user turns since plan (e.g. long 6-hour background task wakeup): still active
  assert.deepEqual(
    evaluatePlanGuard({
      plan,
      goalActive: false,
      unfinishedOnExitTasks: false,
      turnToolNames: new Set(),
      guardFiredCount: 0,
      realUserTurnsSincePlan: 0,
    }),
    ["Finish integration"],
  );
  // 1 real user turn since plan (e.g. user said "continue"): still active
  assert.deepEqual(
    evaluatePlanGuard({
      plan,
      goalActive: false,
      unfinishedOnExitTasks: false,
      turnToolNames: new Set(),
      guardFiredCount: 0,
      realUserTurnsSincePlan: 1,
    }),
    ["Finish integration"],
  );
  // >= 2 real user turns since plan without update_plan: stale abandoned plan -> pass through
  assert.equal(
    evaluatePlanGuard({
      plan,
      goalActive: false,
      unfinishedOnExitTasks: false,
      turnToolNames: new Set(),
      guardFiredCount: 0,
      realUserTurnsSincePlan: 2,
    }),
    null,
  );
});

// Integration over the real persistence path: planGuardReminder reads projected
// messages (includeIds:true backfills ts; internal kinds survive as _rind_meta
// on user-role messages), so the turn counter must work against that projection.
test("plan_guard freshness integrates with real persistence: stale plans pass, snapshots never count", async t => {
  const fireSteps = [
    { content: "Wrapping up." },
    {
      tool_calls: [
        {
          id: "tc_pg_close",
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: "never finished", status: "completed" }] }),
        },
      ],
      content: "Marked the plan complete.",
    },
    { content: "Done — plan closed out." },
  ];

  // Fixture: persist a kickoff (materializes the session dir), write the plan,
  // then place the plan's mtime at kickoffWallClock + offsetMs. Fire assertions
  // hold for any counted-turn total <= maxStale (0 or 1); the stale assertion
  // deterministically reaches >= 2 counted turns.
  const mkFresh = async (t, steps, offsetMs) => {
    const h = await harness(t, steps);
    const t0 = Date.now();
    await h.store.persistUserInput("kickoff", { content: "kickoff" });
    writePlanFile(h.store.sessionBasePath, [{ step: "never finished", status: "pending" }]);
    datePlanFile(h.store.sessionBasePath, t0 + offsetMs);
    return h;
  };

  // Case 1 — plan placed in the future (+5s): kickoff and the in-turn query both
  // predate it -> 0 counted turns -> guard still fires on the quiet round.
  {
    const { store, client, runtime } = await mkFresh(t, fireSteps, 5000);
    for await (const _ of runtime.runTurn({ query: "continue" })) void _;
    assert.equal(client.seenMessages.length, 3, "0 turns since plan -> guard fires, then update_plan close-out");
    assert.equal(guardMessages(await store.getMessagesSlice({ includeInternal: true })).length, 1);
  }

  // Case 2 — skill_snapshot / team_delivery messages persisted after the plan
  // arrive as role=user with _rind_meta and must NOT count as real user turns.
  {
    const { store, client, runtime } = await mkFresh(t, fireSteps, 8);
    await new Promise(resolve => setTimeout(resolve, 15));
    await store.persistMessage("user", "## $skill-body\nDeploy checklist markdown...", { meta: { kind: "skill_snapshot" } });
    await store.persistMessage("user", "## $another-skill\nMore skill text...", { meta: { kind: "skill_snapshot" } });
    await store.persistMessage("user", "Delegated work settled: member-a report", { meta: { kind: "team_delivery" } });
    for await (const _ of runtime.runTurn({ query: "continue" })) void _;
    assert.equal(client.seenMessages.length, 3, "internal-kind messages do not pollute the counter -> guard fires, then close-out");
    assert.equal(guardMessages(await store.getMessagesSlice({ includeInternal: true })).length, 1);
  }

  // Case 3 — 2 real user turns persisted after the plan + the driving query:
  // stale plan -> guard passes through even though the steps are unfinished.
  {
    const { store, client, runtime } = await mkFresh(t, [{ content: "Straight reply." }], 8);
    await new Promise(resolve => setTimeout(resolve, 15));
    await store.persistMessage("user", "first follow-up request");
    await store.persistMessage("user", "second follow-up request");
    const events = [];
    for await (const event of runtime.runTurn({ query: "third follow-up" })) events.push(event);
    assert.ok(events.some(e => e.type === "turn_completed"), "stale-plan turn still completes");
    assert.equal(client.seenMessages.length, 1, "2+ real turns since plan -> guard silent");
    assert.deepEqual(guardMessages(await store.getMessagesSlice({ includeInternal: true })), []);
  }

  // Case 4 — paused/blocked goals defer the guard via the goal rail itself
  // (counted turns are 0 here); a no-goal control on the same fixture fires once.
  for (const status of [null, "paused", "blocked"]) {
    const { store, client, runtime } = await mkFresh(t, fireSteps, 5000);
    if (status) {
      await store.setGoal("Ship the release");
      await store.setGoalStatus(status);
    }
    const events = [];
    for await (const event of runtime.runTurn({ query: "continue" })) events.push(event);
    assert.ok(events.some(e => e.type === "turn_completed"), `goal ${status}: turn completes`);
    const guards = guardMessages(await store.getMessagesSlice({ includeInternal: true }));
    if (status === null) {
      assert.equal(client.seenMessages.length, 3, "goal control (no goal): guard fires, then close-out");
      assert.equal(guards.length, 1, "goal control (no goal): guard fired once");
    } else {
      // Defer means the turn simply ends after the quiet round: no reminder, no extra sampling.
      assert.equal(client.seenMessages.length, 1, `goal ${status}: guard deferred, turn ends quietly`);
      assert.deepEqual(guards, [], `goal ${status}: no reminder persisted`);
    }
  }
});
