import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  AgentRuntime,
  CompactionService,
  ContextBudget,
  ContextEstimator,
  ContextManager,
  DefaultToolRegistry,
  EXTERNAL_TOOLS_NOTICE_MAX_CHARS,
  JsonlSessionStore,
  MessageStreamParser,
  ToolCallProcessor,
  ToolExecutor,
  ToolResultNormalizer,
  TurnRunner,
  buildExternalToolsNotice,
  buildSystemPrompt,
  buildExternalToolsResolvedNotice,
  createExternalToolConfigWatch,
  externalToolWarningsDir,
  externalToolWarningsFile,
  fingerprintExternalToolRejections,
  publishExternalToolWarnings,
  sameExternalToolRejections,
} from "../dist/index.js";
import { EXTERNAL_TOOLS_RECHECK_TIMEOUT_MS } from "../dist/infrastructure/external-tool-config-watch.js";

function mkTmp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rind-ext-notice-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

const issue = overrides => ({
  kind: "rejected",
  code: "tool_description_too_long",
  source: "/team/.rind/external-tools.json",
  service: "sreg",
  tool: "sreg_show",
  expected: "description <= 500 chars",
  actual: { kind: "length", value: 600, limit: 500 },
  message: '[external-tools] skipped tool in service "sreg": description for "sreg_show" exceeds 500 chars',
  ...overrides,
});

// ===== prompt text =====

test("notice: lists each rejected line under its config file, last, within the cap", () => {
  const rejected = [
    issue({ code: "file_version", service: null, tool: null, expected: "version == 1", actual: { kind: "version", value: 3 }, message: "[external-tools] skipped config /team/.rind/external-tools.json: version must be 1 (got 3)" }),
    issue(),
    issue({ source: "/home/u/.rind/external-tools.json", code: "service_instructions_too_long", tool: null, expected: "instructions <= 2000 chars", actual: { kind: "length", value: 2100, limit: 2000 }, message: '[external-tools] skipped service "wordy": instructions exceed 2000 chars' }),
  ];
  const text = buildExternalToolsNotice(rejected);
  assert.ok(text.startsWith("<external_tools_notice>\n"));
  assert.ok(text.endsWith("</external_tools_notice>"));
  assert.match(text, /did NOT load\. Their tools are not available in this session; do not claim to have used them\. Report this to the user\. Do not edit the config files unless the user asks you to\./);
  assert.match(text, /Full list: `rind external-tools check`\./);
  // grouped per file, in first-seen order; a file-level line does not repeat its path
  const teamAt = text.indexOf("/team/.rind/external-tools.json\n- version must be 1 (got 3)\n");
  const userAt = text.indexOf("/home/u/.rind/external-tools.json\n");
  assert.ok(teamAt > 0 && userAt > teamAt, text);
  assert.match(text, /\n- skipped tool in service "sreg": description for "sreg_show" exceeds 500 chars\n/);
  assert.match(text, /\n- skipped service "wordy": instructions exceed 2000 chars\n/);
  assert.ok(!text.includes("[external-tools]"), "the stderr prefix is dropped inside the session");
});

test("notice: folds long lists per file and escapes markup, never exceeding the cap", () => {
  const many = Array.from({ length: 200 }, (_, i) =>
    issue({
      source: `/very/long/team/path/<${i % 40}>/&/.rind/external-tools.json`,
      code: "service_transport_invalid",
      tool: null,
      actual: null,
      message: `[external-tools] skipped service "svc_${i}": transport must be <"stdio"> & ok`,
    }),
  );
  const text = buildExternalToolsNotice(many);
  assert.ok(text.length <= EXTERNAL_TOOLS_NOTICE_MAX_CHARS, `length ${text.length}`);
  assert.match(text, /\(\+\d+ more in this file\)/);
  assert.match(text, /\(\+\d+ more config files not shown\)/);
  assert.match(text, /&lt;\d+&gt;|&lt;0&gt;/);
  assert.ok(!text.includes("<&>"), "raw markup from paths is escaped");
  assert.ok(!/<"stdio">/.test(text), "raw markup from reasons is escaped");
  assert.ok(text.endsWith("</external_tools_notice>"), "folding keeps the closing tag");
  // A cap below the closing tag cannot be honoured; anything roomy enough is.
  for (const maxChars of [300, 400, 1500]) {
    const sized = buildExternalToolsNotice(many, { maxChars });
    assert.ok(sized.length <= maxChars, `maxChars ${maxChars}: got ${sized.length}`);
    assert.ok(sized.endsWith("</external_tools_notice>"), `maxChars ${maxChars} keeps the closing tag`);
  }
});

test("notice: the fixed variant is one line and says the tools need a new session", () => {
  const text = buildExternalToolsResolvedNotice();
  assert.match(text, /^<external_tools_notice>\nThe external tool config .* has been fixed\. Its tools load in a NEW session and are still not available in this one\.\n<\/external_tools_notice>$/);
});

test("sameExternalToolRejections: equal after a re-read, different on any stable field", () => {
  const a = [issue()];
  assert.equal(sameExternalToolRejections(a, [issue()]), true, "a re-read of the same config is 'same'");
  assert.equal(sameExternalToolRejections(a, [issue({ message: "stderr text changed" })]), true, "stderr text is not part of identity");
  assert.equal(sameExternalToolRejections(a, [issue({ actual: { kind: "length", value: 601, limit: 500 } })]), false);
  assert.equal(sameExternalToolRejections(a, [issue({ code: "other" })]), false);
  assert.equal(sameExternalToolRejections(a, [issue({ source: "/elsewhere/.rind/external-tools.json" })]), false);
  assert.equal(sameExternalToolRejections([], []), true);
  assert.equal(sameExternalToolRejections(a, []), false);
});

// ===== re-check before a turn =====

const stampOf = file => {
  const s = fs.statSync(file);
  return { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size };
};

function setupWatch(t) {
  const tmp = mkTmp(t);
  const file = path.join(tmp, "external-tools.json");
  const write = version => fs.writeFileSync(file, JSON.stringify({ version, services: [] }));
  write(3);
  const first = { sourceStamps: { [file]: stampOf(file) } };
  const calls = { reloads: 0, reloadsAfter: [], notified: [] };
  const watch = createExternalToolConfigWatch({
    sourceStamps: first.sourceStamps,
    reload: () => {
      calls.reloads += 1;
      // like the real loader: a missing file is simply not a config
      const rejected = !fs.existsSync(file) || JSON.parse(fs.readFileSync(file, "utf8")).version === 1 ? [] : [issue({ source: file })];
      return { rejected, sources: [file], sourceStamps: fs.existsSync(file) ? { [file]: stampOf(file) } : {} };
    },
    onReload: loaded => calls.notified.push(loaded),
  });
  return { tmp, file, write, calls, watch };
}

test("watch: an unchanged config is not reloaded and reports null", async t => {
  const { file, calls, watch } = setupWatch(t);
  assert.deepEqual(await watch.check(), { rejected: null });
  assert.equal(calls.reloads, 0);
  // touching the file without changing its bytes is a change (mtime moved)
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  assert.equal((await watch.check()).rejected.length, 1, "reload happened after an mtime change");
  assert.equal(calls.reloads, 1);
  assert.deepEqual(await watch.check(), { rejected: null }, "the reload's own stamps became the baseline");
  assert.equal(calls.reloads, 1);
});

test("watch: a fixed config reloads to zero rejections; a deleted config reloads too", async t => {
  const { file, write, calls, watch } = setupWatch(t);
  await new Promise(resolve => setTimeout(resolve, 12));
  write(1); // same size as version 3: mtime must carry the change
  const fixed = await watch.check();
  assert.deepEqual(fixed, { rejected: [] });
  assert.equal(calls.notified.length, 1, "stderr/state publication runs once per real reload");
  fs.unlinkSync(file);
  assert.deepEqual(await watch.check(), { rejected: [] }, "a vanished file is a change");
  assert.equal(calls.reloads, 2);
});

test("watch: a hung stat times out and leaves the baseline alone", async () => {
  let reloads = 0;
  const watch = createExternalToolConfigWatch({
    sourceStamps: { "/dfs/hung/external-tools.json": { mtimeMs: 1, ctimeMs: 1, size: 1 } },
    timeoutMs: 20,
    stat: () => new Promise(() => {}),
    reload: () => {
      reloads += 1;
      return { rejected: [issue()], sources: [], sourceStamps: {} };
    },
  });
  const started = Date.now();
  assert.deepEqual(await watch.check(), { rejected: null });
  assert.ok(Date.now() - started < 2000, "the turn is not held by the mount");
  assert.equal(reloads, 0);
});

test("watch: the timeout is let go once stat has answered, so a finished check holds no process up", { timeout: 30_000 }, async t => {
  // Observed in a child process, where "holds nothing up" is seen rather than inferred: the child
  // ends when its event loop drains, and nothing else is on it. A timeout that outlives the check
  // keeps the child alive until it fires, two seconds after stat has already answered.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rind-notice-timer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const watchModule = new URL("../dist/infrastructure/external-tool-config-watch.js", import.meta.url).href;
  const script = path.join(dir, "check.mjs");
  fs.writeFileSync(
    script,
    [
      `import { createExternalToolConfigWatch } from ${JSON.stringify(watchModule)};`,
      "const watch = createExternalToolConfigWatch({",
      '  sourceStamps: { "/not/a/real/external-tools.json": { mtimeMs: 1, ctimeMs: 1, size: 1 } },',
      '  stat: process.argv[2] === "hung" ? () => new Promise(() => {}) : undefined,',
      '  reload: () => { throw new Error("nothing is behind these stamps"); },',
      "});",
      "const result = await watch.check();",
      'const timeouts = process.getActiveResourcesInfo().filter(name => name === "Timeout").length;',
      'process.stdout.write(JSON.stringify({ rejected: result.rejected, timeouts }) + "\\n");',
      "// No process.exit: the child ends when its event loop has nothing left.",
    ].join("\n") + "\n",
  );
  const run = async mode => {
    const child = spawn(process.execPath, [script, mode], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let answeredAt;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
      answeredAt ??= Date.now();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => (stderr += chunk));
    const startedAt = Date.now();
    const exit = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve({ code, signal, at: Date.now() }));
    });
    assert.deepEqual({ code: exit.code, signal: exit.signal, stderr }, { code: 0, signal: null, stderr: "" }, mode);
    assert.ok(answeredAt !== undefined, `${mode}: the child reports before it ends`);
    return { report: JSON.parse(stdout), lingered: exit.at - answeredAt, took: exit.at - startedAt };
  };

  // stat answers at once (ENOENT, which counts as a change): nothing is left on the loop afterwards.
  const quick = await run("quick");
  assert.deepEqual(quick.report, { rejected: null, timeouts: 0 }, "no timeout outlives a check that stat answered");
  assert.ok(quick.lingered < EXTERNAL_TOOLS_RECHECK_TIMEOUT_MS / 2, `the child ends at once, not when the timeout fires (${quick.lingered} ms)`);

  // stat never answers: that same timeout is what ends the check, with nothing else keeping the loop alive.
  const hung = await run("hung");
  assert.deepEqual(hung.report, { rejected: null, timeouts: 0 }, "cut off by the timeout");
  assert.ok(hung.took >= EXTERNAL_TOOLS_RECHECK_TIMEOUT_MS - 100, "and not before it");
});

test("watch: a stat error counts as a change, a throwing reload reports null", async () => {
  let reloads = 0;
  const failing = createExternalToolConfigWatch({
    sourceStamps: { f: { mtimeMs: 1, ctimeMs: 1, size: 1 } },
    stat: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    reload: () => {
      reloads += 1;
      throw new Error("loader exploded");
    },
  });
  assert.deepEqual(await failing.check(), { rejected: null });
  assert.equal(reloads, 1, "the stat failure did trigger a reload attempt");
  const empty = createExternalToolConfigWatch({ sourceStamps: {}, reload: () => ({ rejected: [], sources: [], sourceStamps: {} }) });
  assert.deepEqual(await empty.check(), { rejected: null });
});

// ===== per-source state file =====

function home(t) {
  const tmp = mkTmp(t);
  return { home: tmp, dir: externalToolWarningsDir(tmp) };
}

test("state file: written on first sight, unchanged on the same rejections, removed once fixed", t => {
  const { home: rindHome, dir } = home(t);
  const source = "/team/.rind/external-tools.json";
  const file = externalToolWarningsFile(source, rindHome);
  assert.equal(path.dirname(file), dir);
  assert.match(path.basename(file), /^[0-9a-f]{32}\.json$/);

  const first = publishExternalToolWarnings({ rejected: [issue()], sources: [source] }, { rindHome });
  assert.deepEqual([first.written, first.removed, first.error], [1, 0, null]);
  assert.ok(fs.existsSync(dir));
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(record.schema, 1);
  assert.equal(record.source, source);
  assert.equal(record.fingerprint, fingerprintExternalToolRejections([issue()]));
  assert.match(record.updated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(record.rejected, [
    { code: "tool_description_too_long", service: "sreg", tool: "sreg_show", expected: "description <= 500 chars", actual: { kind: "length", value: 600, limit: 500 } },
  ]);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("message"), "no stderr text on disk");
  assert.equal(fs.statSync(file).mode & 0o077, 0, "owner-only");

  const mtime = fs.statSync(file).mtimeMs;
  const again = publishExternalToolWarnings({ rejected: [issue()], sources: [source] }, { rindHome });
  assert.deepEqual([again.written, again.removed], [0, 0], "same rejections: nothing written");
  assert.equal(fs.statSync(file).mtimeMs, mtime);

  const changed = publishExternalToolWarnings(
    { rejected: [issue(), issue({ code: "service_name_invalid", service: null, tool: null, actual: null })], sources: [source] },
    { rindHome },
  );
  assert.equal(changed.written, 1, "a changed rejection list is republished");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).rejected.length, 2);

  const fixed = publishExternalToolWarnings({ rejected: [], sources: [source] }, { rindHome });
  assert.deepEqual([fixed.written, fixed.removed, fixed.error], [0, 1, null]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(dir).length, 0, "no temporary files left behind");
});

test("state file: a clean config never creates the directory", t => {
  const { home: rindHome, dir } = home(t);
  const outcome = publishExternalToolWarnings({ rejected: [], sources: ["/team/.rind/external-tools.json"] }, { rindHome });
  assert.deepEqual([outcome.written, outcome.removed, outcome.error], [0, 0, null]);
  assert.equal(fs.existsSync(dir), false, "no directory for a healthy machine");
});

test("state file: a clean load only removes its own sources; a config that vanished is cleaned up", t => {
  const { home: rindHome, dir } = home(t);
  const mine = "/teams/mine/.rind/external-tools.json";
  const theirs = "/teams/theirs/.rind/external-tools.json";
  const realDir = path.dirname(rindHome);
  const vanished = path.join(realDir, "vanished-external-tools.json");
  fs.writeFileSync(vanished, "{}");
  publishExternalToolWarnings({ rejected: [issue({ source: mine }), issue({ source: theirs }), issue({ source: vanished })], sources: [mine, theirs, vanished] }, { rindHome });
  assert.equal(fs.readdirSync(dir).length, 3);
  // mine is fixed now; theirs was not part of this load; vanished was deleted from disk
  fs.unlinkSync(vanished);
  const outcome = publishExternalToolWarnings({ rejected: [issue({ source: theirs })], sources: [mine, theirs] }, { rindHome });
  assert.deepEqual([outcome.written, outcome.removed], [0, 2]);
  assert.equal(fs.existsSync(externalToolWarningsFile(mine, rindHome)), false);
  assert.equal(fs.existsSync(externalToolWarningsFile(vanished, rindHome)), false);
  assert.equal(fs.existsSync(externalToolWarningsFile(theirs, rindHome)), true, "another source's reminder is not ours to remove");
  assert.equal(JSON.parse(fs.readFileSync(externalToolWarningsFile(theirs, rindHome), "utf8")).source, theirs);
});

test("state file: an unusable home reports the error and never throws", t => {
  const { home: rindHome, dir } = home(t);
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o500); // read-only directory
  let outcome;
  try {
    outcome = publishExternalToolWarnings({ rejected: [issue()], sources: ["/team/.rind/external-tools.json"] }, { rindHome });
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  assert.equal(outcome.written, 0);
  assert.match(String(outcome.error), /EACCES/);
  assert.equal(fs.readdirSync(dir).length, 0);
  const cleanDir = publishExternalToolWarnings({ rejected: [], sources: [] }, { rindHome: path.join(rindHome, "does-not-exist") });
  assert.deepEqual([cleanDir.written, cleanDir.removed, cleanDir.error], [0, 0, null]);
});

test("state file: several processes publishing the same source converge on one valid file", t => {
  const { home: rindHome, dir } = home(t);
  const source = "/team/.rind/external-tools.json";
  const script = `
    const { publishExternalToolWarnings } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
    const issue = ${JSON.stringify(issue())};
    const outcome = publishExternalToolWarnings({ rejected: [issue], sources: [${JSON.stringify(source)}] }, { rindHome: ${JSON.stringify(rindHome)} });
    if (outcome.error) { process.stderr.write(outcome.error); process.exit(1); }
  `;
  const workers = Array.from({ length: 6 }, () =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }),
  );
  assert.deepEqual(workers.map(w => w.status), [0, 0, 0, 0, 0, 0], workers.map(w => w.stderr).join("\n"));
  assert.deepEqual(fs.readdirSync(dir), [path.basename(externalToolWarningsFile(source, rindHome))]);
  assert.equal(JSON.parse(fs.readFileSync(externalToolWarningsFile(source, rindHome), "utf8")).source, source);
  assert.equal(workers.map(w => w.status === 0).length, 6);
});

// ===== AgentRuntime: where the notice sits and how it changes =====

class ScriptedChatClient {
  constructor() {
    this.model = "scripted-model";
    this.seen = [];
  }
  async create(messages) {
    this.seen.push(messages);
    return { content: "Done.", tool_calls: [], usage: { input_tokens: 100, output_tokens: 5, cached_tokens: 0, reasoning_tokens: 0 }, reasoning_content: null, finish_reason: "stop" };
  }
  async *stream(messages) {
    this.seen.push(messages);
    yield { kind: "text_delta", text: "Done." };
    yield { kind: "usage", usage: { input_tokens: 100, output_tokens: 5, cached_tokens: 0, reasoning_tokens: 0 } };
    yield { kind: "completed", stop_reason: "stop" };
  }
}

test("AgentRuntime: the notice stays the last runtime system message across setExternalInstructions and re-checks", async t => {
  const tmp = mkTmp(t);
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace);
  const store = new JsonlSessionStore({
    sessionDir: path.join(tmp, "sessions"),
    workspaceRoot: workspace,
    model: "scripted-model",
    provider: "openai",
    systemPrompt: buildSystemPrompt({ environment: "Platform: test", enableUserQuestion: false }),
  });
  await store.initialize();
  const registry = new DefaultToolRegistry([]);
  const client = new ScriptedChatClient();
  const runner = new TurnRunner({
    chatClient: client,
    toolProcessor: new ToolCallProcessor({ toolExecutor: new ToolExecutor(registry), toolResultNormalizer: new ToolResultNormalizer() }),
    streamParser: new MessageStreamParser(),
    toolSchemas: registry.schemas,
    contextManager: new ContextManager({ estimator: new ContextEstimator(new ContextBudget()) }),
    compactionService: new CompactionService(),
  });
  let next = null;
  const runtime = new AgentRuntime({
    turnRunner: runner,
    sessionStore: store,
    runtimeSystemMessages: [
      { role: "system", content: "main slot instructions", _context_kind: "external_tools" },
      { role: "system", content: '<service name="alpha">\nUse alpha.\n</service>', _context_kind: "external_tools_slot" },
    ],
    externalToolNotice: { rejected: [issue()], refresh: async () => next },
  });
  const run = async query => {
    for await (const _event of runtime.runTurn({ query })) {
      // drain
    }
  };
  /** The system block of the last outbound request, with the notice's position. */
  const block = () => {
    const contents = client.seen.at(-1).filter(m => m.role === "system").map(m => String(m.content));
    return { contents, notice: contents.findIndex(c => c.startsWith("<external_tools_notice>")) };
  };

  await run("one");
  let current = block();
  assert.match(current.contents[0], /operational_guidelines/, "the persisted main system prompt leads");
  assert.ok(current.notice > current.contents.indexOf('<service name="alpha">'), "the notice follows the mounted services' instructions");
  assert.ok(current.notice > current.contents.indexOf("main slot instructions"));
  assert.ok(current.contents.slice(current.notice).every(c => !c.includes("<service ")), "no service block comes after the notice");

  runtime.setExternalInstructions("new main slot instructions");
  await run("two");
  current = block();
  assert.ok(current.contents.includes("new main slot instructions"));
  assert.ok(current.notice > current.contents.indexOf("new main slot instructions"), "still last after setExternalInstructions");

  const before = current.contents;
  next = [issue()];
  await run("same after a re-read");
  assert.deepEqual(block().contents, before, "same rejections: byte-identical request");

  next = [issue({ code: "file_version", service: null, tool: null, actual: { kind: "version", value: 9 }, message: "[external-tools] skipped config /team/.rind/external-tools.json: version must be 1 (got 9)" })];
  await run("changed");
  assert.match(block().contents.at(-1), /version must be 1 \(got 9\)/, "a changed rejection list replaces the notice");

  next = [];
  await run("fixed");
  assert.match(block().contents.at(-1), /has been fixed\. Its tools load in a NEW session/);

  next = null;
  const fixed = block().contents;
  await run("could not tell");
  assert.deepEqual(block().contents, fixed, "a re-check that could not tell keeps the notice");

  assert.ok(!fs.readFileSync(path.join(tmp, "sessions", store.sessionId, "messages.jsonl"), "utf8").includes("external_tools_notice"), "never persisted");
});

test("AgentRuntime: without rejections there is no notice and the re-check is never called", async t => {
  const tmp = mkTmp(t);
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace);
  const store = new JsonlSessionStore({ sessionDir: path.join(tmp, "sessions"), workspaceRoot: workspace, model: "scripted-model", provider: "openai" });
  await store.initialize();
  const registry = new DefaultToolRegistry([]);
  const client = new ScriptedChatClient();
  let checks = 0;
  const runtime = new AgentRuntime({
    turnRunner: new TurnRunner({
      chatClient: client,
      toolProcessor: new ToolCallProcessor({ toolExecutor: new ToolExecutor(registry), toolResultNormalizer: new ToolResultNormalizer() }),
      streamParser: new MessageStreamParser(),
      toolSchemas: registry.schemas,
      contextManager: new ContextManager({ estimator: new ContextEstimator(new ContextBudget()) }),
      compactionService: new CompactionService(),
    }),
    sessionStore: store,
    runtimeSystemMessages: [{ role: "system", content: '<service name="alpha">\nUse alpha.\n</service>', _context_kind: "external_tools_slot" }],
    externalToolNotice: { rejected: [], refresh: async () => (checks += 1, null) },
  });
  for await (const _event of runtime.runTurn({ query: "clean" })) {
    // drain
  }
  assert.equal(checks, 0, "a clean config is never re-checked");
  assert.ok(client.seen.at(-1).filter(m => m.role === "system").every(m => !String(m.content).includes("external_tools_notice")));
});

test("AgentRuntime: the notice stays out of the compaction summary and comes back after it", async t => {
  const tmp = mkTmp(t);
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace);
  const store = new JsonlSessionStore({
    sessionDir: path.join(tmp, "sessions"),
    workspaceRoot: workspace,
    model: "scripted-model",
    provider: "openai",
    systemPrompt: "System prompt.",
  });
  await store.initialize();
  await store.persistUserInput("Historical context item alpha ".repeat(1500));
  await store.persistMessage("assistant", "Completed alpha work ".repeat(1500));

  // Records the summariser's input (create) separately from the model's requests (stream).
  const summariserInputs = [];
  const modelRequests = [];
  const client = {
    model: "scripted-model",
    async create(messages) {
      summariserInputs.push(structuredClone(messages));
      return { content: "Summary: alpha module finished.", tool_calls: [], usage: { input_tokens: 90, output_tokens: 30, cached_input_tokens: 10, reasoning_output_tokens: 5 }, reasoning_content: null, finish_reason: "stop" };
    },
    async *stream(messages) {
      modelRequests.push(structuredClone(messages));
      yield { kind: "text_delta", text: "Proceeding." };
      yield { kind: "usage", usage: { input_tokens: 110, output_tokens: 25, cached_tokens: 22, reasoning_tokens: 4 } };
      yield { kind: "completed", stop_reason: "stop" };
    },
  };
  const registry = new DefaultToolRegistry([]);
  // The window sits at 1.35x the history: above the 50% auto-compact threshold,
  // yet the summary budget holds the whole history. With a tiny window the
  // summariser drops the oldest messages for budget reasons alone, which would
  // hide whether system messages reach it at all. (The budget derives its
  // limits at construction, so it is built with the final window, not resized.)
  const historyTokens = new ContextEstimator(new ContextBudget({ contextWindowTokens: 1 << 20 }))
    .estimateMessages(await store.getMessagesSlice()).estimated_input_tokens;
  assert.ok(historyTokens > 1000, `the history is long enough to compact (${historyTokens} tokens)`);
  const estimator = new ContextEstimator(
    new ContextBudget({ contextWindowTokens: Math.ceil(historyTokens * 1.35), autoCompactTokenLimitPercent: 50 }),
  );
  const runtime = new AgentRuntime({
    turnRunner: new TurnRunner({
      chatClient: client,
      toolProcessor: new ToolCallProcessor({ toolExecutor: new ToolExecutor(registry), toolResultNormalizer: new ToolResultNormalizer() }),
      streamParser: new MessageStreamParser(),
      toolSchemas: registry.schemas,
      contextManager: new ContextManager({ estimator }),
      compactionService: new CompactionService(),
    }),
    sessionStore: store,
    runtimeSystemMessages: [{ role: "system", content: '<service name="alpha">\nUse alpha.\n</service>', _context_kind: "external_tools_slot" }],
    externalToolNotice: { rejected: [issue()], refresh: async () => null },
  });
  const events = [];
  for await (const event of runtime.runTurn({ query: "Start beta work" })) events.push(event);
  assert.ok(events.some(event => event.type === "context_compacted"), "the turn really compacted");
  assert.equal(summariserInputs.length, 1, "one summariser call");

  // The summariser did read the history (so nothing was dropped for budget)…
  const summariserInput = JSON.stringify(summariserInputs[0]);
  assert.ok(summariserInput.includes("Completed alpha work"), "the summariser saw the history");
  assert.ok(!summariserInput.includes("did not fit the summary budget"), "nothing was dropped for budget");
  // …but never the notice, so no summary can be derived from it.
  for (const needle of ["<external_tools_notice>", "/team/.rind/external-tools.json", "version must be 1", "Report this to the user", "Use alpha."]) {
    assert.equal(summariserInput.includes(needle), false, `the summariser input carries ${needle}`);
  }

  // The next model request: main prompt, service block, notice, then the
  // compact continuation pair, then the retained query. The notice is there
  // once, still the last runtime system message, so the model keeps knowing.
  assert.equal(modelRequests.length, 1);
  const request = modelRequests[0];
  const contents = request.filter(m => m.role === "system").map(m => String(m.content));
  assert.equal(contents.filter(c => c.includes("<external_tools_notice>")).length, 1);
  const noticeAtSystem = contents.findIndex(c => c.includes("<external_tools_notice>"));
  assert.ok(noticeAtSystem > contents.findIndex(c => c.includes('<service name="alpha">')), "still after the mounted services");
  assert.equal(noticeAtSystem, contents.length - 1, "and still the last system message");
  const noticeAt = request.findIndex(m => String(m.content).includes("<external_tools_notice>"));
  const continuationAt = request.findIndex(m => m.role === "user" && String(m.content).includes("compacted"));
  assert.equal(continuationAt, noticeAt + 1, "the compact continuation follows the notice");
  const tail = request.slice(continuationAt);
  assert.deepEqual(tail.map(m => m.role), ["user", "assistant", "user"], "continuation, handoff summary, then the retained query");
  assert.ok(String(tail[0].content).startsWith("Continue from the compacted conversation state."));
  assert.equal(String(tail[1].content), "Summary: alpha module finished.", "the handoff is the summary the summariser wrote");
  assert.equal(String(tail[2].content), "Start beta work", "the query of this turn is retained after the handoff");

  const persisted = fs.readFileSync(path.join(tmp, "sessions", store.sessionId, "messages.jsonl"), "utf8");
  assert.ok(!persisted.includes("<external_tools_notice>") && !persisted.includes("/team/.rind/external-tools.json"), "never persisted, compaction included");
});
