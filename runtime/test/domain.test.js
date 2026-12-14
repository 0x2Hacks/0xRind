import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CancellationTokenSource,
  CancelledError,
  normalizeGoal,
  normalizePlan,
  parseToolArgs,
  validateCompactHandoffBoundary,
  validateModelMessageBoundary,
  buildSystemPrompt,
  buildGoalPolicyPrompt,
  buildGoalCheckpointPrompt,
  RIND_VERSION,
} from "../dist/index.js";
import { refreshSystemPrompt } from "../dist/prompts.js";
import { USER_QUESTION_TOOL_SPECS } from "../dist/infrastructure/tools/control-tools.js";
import { buildUserQuestionEvent, runUserQuestion } from "../dist/application/tool-processor.js";
import {
  normalizeQuestionAnswers,
  normalizeUserQuestions,
  parseOptionLabel,
} from "../dist/protocol/runtime-protocol.js";

test("CancellationTokenSource propagates reason, notifies callbacks, and rejects wait()", async () => {
  const source = new CancellationTokenSource();
  assert.equal(source.token.isCancelled, false);
  let called = false;
  const unregister = source.token.registerCallback(() => {
    called = true;
  });
  unregister();
  source.token.registerCallback(() => {
    called = true;
  });

  const waitPromise = source.token.wait();
  source.cancel("user_interrupt");
  assert.equal(source.token.isCancelled, true);
  assert.equal(source.token.reason, "user_interrupt");
  assert.equal(called, true);
  await assert.rejects(waitPromise, err => err instanceof CancelledError && err.message === "user_interrupt");
});

test("normalizePlan validates statuses and strips whitespace", () => {
  const plan = normalizePlan([
    { step: "  Read code  ", status: "completed" },
    { step: "Write tests", status: "in_progress" },
    { step: "Run suite", status: "pending" },
  ]);
  assert.deepEqual(plan, [
    { step: "Read code", status: "completed" },
    { step: "Write tests", status: "in_progress" },
    { step: "Run suite", status: "pending" },
  ]);
  assert.throws(
    () => normalizePlan([{ step: "   ", status: "pending" }]),
    /non-empty step/i,
  );
  assert.throws(
    () => normalizePlan([{ step: "A", status: "blocked" }]),
    /invalid status/i,
  );
});

test("normalizeGoal validates objective and status", () => {
  const state = normalizeGoal({
    objective: " Complete migration ",
    status: "active",
  });
  assert.equal(state.objective, "Complete migration");
  assert.equal(state.status, "active");
  assert.throws(
    () => normalizeGoal({ objective: "", status: "active" }),
    /objective/i,
  );
});

test("validateModelMessageBoundary enforces system-prefix and tool-call pairing", () => {
  assert.deepEqual(
    validateModelMessageBoundary([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ]),
    { ok: true, detail: {} },
  );

  const orphanTool = validateModelMessageBoundary([
    { role: "user", content: "hi" },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ]);
  assert.equal(orphanTool.ok, false);

  const missingToolResult = validateModelMessageBoundary([
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }],
    },
    { role: "user", content: "next" },
  ]);
  assert.equal(missingToolResult.ok, false);
});

test("validateCompactHandoffBoundary checks continuation and handoff structure", () => {
  const valid = validateCompactHandoffBoundary([
    { role: "system", content: "sys" },
    { role: "user", content: "Continue from compacted context." },
    { role: "assistant", content: "Summary of prior work" },
  ]);
  assert.equal(valid.ok, true);
});

test("parseToolArgs handles valid JSON, empty string, and malformed JSON", () => {
  assert.deepEqual(parseToolArgs('{"path":"a.ts"}'), [{ path: "a.ts" }, null]);
  assert.deepEqual(parseToolArgs(""), [{}, null]);
  const [parsed, err] = parseToolArgs("{bad");
  assert.deepEqual(parsed, {});
  assert.ok(typeof err === "string" && err.length > 0);
});

test("system prompts and version constants are well-formed", () => {
  assert.match(RIND_VERSION, /^\d+\.\d+\.\d+/);
  const sys = buildSystemPrompt({
    environment: "<environment_context>\nCurrent Working Directory (Project Root): /fixture\n</environment_context>",
  });
  assert.match(sys, /You are Rind/);
  assert.match(sys, /update_plan/);
  assert.match(sys, /\/fixture/);
  assert.match(buildGoalPolicyPrompt(), /update_goal/);
  assert.match(buildGoalCheckpointPrompt("Ship feature X"), /Ship feature X/);
});

test("system prompts adapt conditionally to enabled tools and refresh cleanly", () => {
  const env = "<environment_context>\nCurrent Working Directory (Project Root): /fixture\n</environment_context>";
  const defaultSys = buildSystemPrompt({ environment: env });
  assert.match(defaultSys, /ask_user_question/);
  assert.match(defaultSys, /update_plan/);
  assert.match(defaultSys, /Precision, Verification & Safety/);

  const noQuestionSys = buildSystemPrompt({
    environment: env,
    tools: ["read_file", "bash"],
    enableUserQuestion: false,
  });
  assert.ok(!noQuestionSys.includes("ask_user_question"));
  assert.ok(!noQuestionSys.includes("update_plan"));
  assert.match(noQuestionSys, /concise, direct question in plain text/);

  const refreshed = refreshSystemPrompt(defaultSys, { enableUserQuestion: false });
  assert.ok(!refreshed.includes("ask_user_question"));
  assert.match(refreshed, /\/fixture/);
});

// The clarification section gained four decision-brief lines in Commit 17.
// Builtin bodies shipped before that (reconstructed below from the current one)
// do not have them, so they must be removed to reproduce the old body and its
// registered digest.
function withoutDecisionBriefLines(body) {
  const start = body.indexOf("\n   - Ask only for decisions the user must own");
  const stop = body.indexOf("\n\n", start);
  assert.ok(start > 0 && stop > start, "clarification section must end with the decision-brief lines");
  return body.slice(0, start) + body.slice(stop);
}

test("knife 1: pre-v0.0.2 builtin prompts (old communication clause) auto-refresh via registered digests", () => {
  const env = "<environment_context>\nCurrent Working Directory (Project Root): /fixture\n</environment_context>";
  const current = buildSystemPrompt({ environment: env });
  assert.match(current, /The user cannot browse the filesystem/);
  assert.ok(!current.includes("The user shares the same workspace"));

  const newClause =
    "   - The user cannot browse the filesystem; inline in plain words every conclusion, metric, table (name the baseline row), and decision option; expand internal codenames on first use; reference long file contents by path (`path:line`) only. Analyze errors and iterate rather than giving up early.";
  const oldClause =
    "   - The user shares the same workspace: do not dump full contents of files you just wrote; reference file paths (or `path:line`) instead. Analyze errors and iterate rather than giving up early.";
  // Reconstruct the two builtin bodies as shipped at 3ee5d1dc (before knife 1).
  const oldDefault = withoutDecisionBriefLines(buildSystemPrompt({ environment: env })).replace(newClause, oldClause);
  const oldNoQuestion = buildSystemPrompt({ environment: env, enableUserQuestion: false }).replace(newClause, oldClause);
  assert.notEqual(oldDefault, current, "fixture must really be the pre-knife body");

  for (const [oldSys, question] of [[oldDefault, true], [oldNoQuestion, false]]) {
    const refreshed = refreshSystemPrompt(oldSys, { enableUserQuestion: question });
    assert.match(refreshed, /The user cannot browse the filesystem/);
    assert.ok(!refreshed.includes("The user shares the same workspace"));
    assert.match(refreshed, /Analyze errors and iterate rather than giving up early/);
    assert.match(refreshed, /\/fixture/);
  }

  // A genuinely custom prompt (unknown digest) must never be rewritten.
  const custom =
    "You are Rind, an advanced AI software engineer and coding agent.\n<operational_guidelines>\ncustom house rules\n</operational_guidelines>\ntail";
  assert.equal(refreshSystemPrompt(custom), custom);
});

test("Commit 17: ask_user_question carries the decision-brief disciplines, and bodies shipped at 8d39c5c3 auto-refresh to them", () => {
  const env = "<environment_context>\nCurrent Working Directory (Project Root): /fixture\n</environment_context>";
  const current = buildSystemPrompt({ environment: env });
  const disciplines = [
    "Ask only for decisions the user must own: direction, budget, risk, irreversible changes, preferences.",
    "Brief before you ask: end the message that precedes the call with a compact decision brief",
    "the key evidence on both sides (never only the favorable numbers)",
    "Keep each `question` to one short sentence in plain language",
    "Ask one question per call; present several together only when they decide the same thing.",
  ];
  const section = current.slice(
    current.indexOf("**Clarification vs. Autonomy**"),
    current.indexOf("**Clarification vs. Autonomy**") + 3000,
  );
  for (const line of disciplines) assert.ok(section.includes(line), `missing: ${line}`);
  // The rules for asking travel with the tool only.
  const withoutTool = buildSystemPrompt({ environment: env, enableUserQuestion: false });
  assert.ok(!withoutTool.includes("Brief before you ask"));
  assert.match(withoutTool, /concise, direct question in plain text/);

  // The tool's own contract says the same thing.
  const [spec] = USER_QUESTION_TOOL_SPECS;
  assert.equal(spec.schema.function.name, "ask_user_question");
  assert.match(spec.schema.function.description, /compact decision brief/);
  assert.match(spec.schema.function.description, /evidence on both sides/);
  assert.match(spec.schema.function.description, /technical micro-choices/);
  const questions = spec.schema.function.parameters.properties.questions;
  assert.match(questions.description, /Usually one question/);
  assert.match(questions.items.properties.question.description, /One short question in plain language/);
  // Zero schema change: same shape and limits as before.
  assert.deepEqual(
    { minItems: questions.minItems, maxItems: questions.maxItems },
    { minItems: 1, maxItems: 4 },
  );
  assert.deepEqual(
    Object.keys(questions.items.properties).sort(),
    ["header", "multiple", "options", "question"],
  );
  assert.deepEqual(
    Object.keys(questions.items.properties.options.items.properties).sort(),
    ["description", "label"],
  );

  // Reconstruct the builtin body as shipped at 8d39c5c3 (Commit 16): the same
  // section without the four appended lines. Its digest is registered, so a
  // session opened on that body picks the new section up on its next request.
  const oldDefault = withoutDecisionBriefLines(current);
  assert.equal(
    createHash("sha256").update(oldDefault.slice(0, oldDefault.indexOf("\n<environment_context>")).trim(), "utf8").digest("hex"),
    "f3032553e18d17de91bed2d596b579abd777562806e190ef855f8d990ff73d8c",
    "fixture must really be the body shipped at 8d39c5c3",
  );
  const refreshed = refreshSystemPrompt(oldDefault);
  for (const line of disciplines) assert.ok(refreshed.includes(line), `not upgraded: ${line}`);
  assert.match(refreshed, /\/fixture/);
  assert.equal(refreshed, `${buildSystemPrompt({ environment: "" }).trimEnd()}\n${env}`);
});

// Builtin bodies exactly as earlier builds shipped them. `revision` is the commit
// whose prompts.ts produced `content`; older builds opened the body with a blank
// line, which refreshSystemPrompt tolerates.
function builtinPromptShippedAt(revision) {
  const fixtures = JSON.parse(
    readFileSync(new URL("./fixtures/builtin_system_prompts.json", import.meta.url), "utf8"),
  );
  const entry = fixtures.find(item => item.revision === revision);
  assert.ok(entry, `missing builtin prompt fixture for ${revision}`);
  return entry.content;
}

test("Commit 18: the November builtin body auto-refreshes via its registered digest and leaves edited prompts alone", () => {
  const env = "<environment_context>\nCurrent Working Directory (Project Root): /fixture\n</environment_context>";
  const close = "</operational_guidelines>";
  const november = builtinPromptShippedAt("c132a45f");
  // The fixture must really be the body shipped from b0c8332d to c132a45f. Its
  // environment sits outside the guidelines and its cwd line already reads `.`,
  // so trimming the guideline block is the whole normalization.
  const base = november.slice(0, november.indexOf(close) + close.length).trim();
  assert.equal(
    createHash("sha256").update(base, "utf8").digest("hex"),
    "e5062a92410876d2016297459f810c8756917b17fe395c6f66aa6b9c7bd841c8",
  );
  assert.ok(!november.includes("ask_user_question"), "fixture predates the clarification section");
  assert.ok(november.endsWith(env), "fixture ends with its environment block");

  // The stored body predates the tool-aware variants, so the session's own
  // prompt flags decide which current body it becomes; the result is exact and
  // stable.
  for (const enableUserQuestion of [true, false]) {
    const options = { enableUserQuestion };
    const refreshed = refreshSystemPrompt(november, options);
    assert.equal(refreshed, buildSystemPrompt({ environment: env, ...options }));
    assert.equal(refreshSystemPrompt(refreshed, options), refreshed, "refresh must be idempotent");
  }
  assert.match(refreshSystemPrompt(november), /Brief before you ask/);
  assert.ok(!refreshSystemPrompt(november, { enableUserQuestion: false }).includes("Brief before you ask"));

  // The environment the session was opened with survives verbatim.
  const otherEnv = env.replace("/fixture", "/srv/app");
  const storedElsewhere = november.replace(env, otherEnv);
  assert.notEqual(storedElsewhere, november);
  assert.equal(refreshSystemPrompt(storedElsewhere), buildSystemPrompt({ environment: otherEnv }));

  // An unregistered body is never rewritten, even when it opens like the builtin:
  // the user may have edited it.
  const edited = november.replace("You are autonomous, efficient", "You are (house rules) autonomous, efficient");
  assert.notEqual(edited, november);
  assert.equal(refreshSystemPrompt(edited), edited);
  assert.equal(refreshSystemPrompt(edited, { enableUserQuestion: false }), edited);
});

test("multi-question ask_user_question event validation, label badge parsing, and structured answer output", async () => {
  assert.deepEqual(parseOptionLabel("SQLite (Recommended)"), { text: "SQLite", recommended: true });
  assert.deepEqual(parseOptionLabel("暗色主题（推荐）"), { text: "暗色主题", recommended: true });
  assert.deepEqual(parseOptionLabel("PostgreSQL"), { text: "PostgreSQL", recommended: false });

  const sessionStub = { sessionId: "s1", nowIso: () => "2026-11-18T00:00:00Z" };
  const ev = buildUserQuestionEvent({
    session: sessionStub,
    turnId: "t1",
    call: { call_id: "call-1", name: "ask_user_question", arguments: "{}" },
    parsedArgs: {
      questions: [
        {
          header: "Storage",
          question: "Which storage engine should we use?",
          options: [
            { label: "SQLite (Recommended)", description: "Zero-config local database" },
            { label: "PostgreSQL", description: "External relational server" },
          ],
        },
        {
          header: "Surfaces",
          question: "Which surfaces should receive the update?",
          multiple: true,
          options: [
            { label: "CLI", description: "Terminal interface" },
            { label: "Web", description: "Browser interface" },
          ],
        },
      ],
    },
  });
  assert.equal(ev.questions.length, 2);
  assert.equal(ev.questions[0].header, "Storage");
  assert.equal(ev.questions[1].multiple, true);
  assert.equal(normalizeUserQuestions(ev).length, 2);

  assert.throws(
    () =>
      buildUserQuestionEvent({
        session: sessionStub,
        turnId: "t1",
        call: { call_id: "call-2", name: "ask_user_question", arguments: "{}" },
        parsedArgs: { questions: [1, 2, 3, 4, 5].map(n => ({ question: `Q${n}?` })) },
      }),
    /at most 4 questions/,
  );

  const [okStatus, okPayload] = await runUserQuestion(
    async () => [["SQLite (Recommended)"], ["CLI", "Web"]],
    ev,
  );
  assert.equal(okStatus, "completed");
  const parsed = JSON.parse(okPayload);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.answers, [
    {
      header: "Storage",
      question: "Which storage engine should we use?",
      answers: ["SQLite (Recommended)"],
    },
    {
      header: "Surfaces",
      question: "Which surfaces should receive the update?",
      answers: ["CLI", "Web"],
    },
  ]);

  const [skipStatus, skipPayload, skipErr] = await runUserQuestion(async () => [], ev);
  assert.equal(skipStatus, "completed");
  assert.equal(skipErr, "");
  assert.match(skipPayload, /"skipped":true/);
  assert.deepEqual(normalizeQuestionAnswers([[], [""]], 2), []);
});
