import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { RuntimeWorker } from "../dist/server/worker.js";
import { configureFixtureHome } from "./helpers/fixture-provider.mjs";
import {
  externalToolWarningsDir,
  externalToolWarningsFile,
} from "../dist/index.js";

// End to end through the real entry points: RuntimeWorker → ExecutionService
// (buildExecution) → buildAgentContainer → AgentRuntime.runTurn, with a local
// OpenAI-chat-compatible endpoint that records every outbound request. The
// worker's RIND_HOME is a temporary directory, so the state files land there.

const svc = overrides => ({
  name: "alpha",
  transport: "stdio",
  command: process.execPath,
  args: [],
  tools: [{ name: "alpha_ping", description: "alpha ping", parameters: { type: "object", properties: {}, required: [] } }],
  ...overrides,
});

async function startFixtureProvider() {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-fast" }] }));
      return;
    }
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      seenRequests.push(body);
      const userMsgs = (body.messages || []).filter(m => m.role === "user");
      const reply = `Echo: ${String(userMsgs.at(-1)?.content || "").slice(0, 40)}`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    seenRequests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const systemMessages = request => (request.messages || []).filter(m => m.role === "system");
const notices = request => systemMessages(request).filter(m => String(m.content).includes("<external_tools_notice>"));

async function setup(t) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-ext-notice-e2e-"));
  const rindHome = path.join(tmp, "home");
  const team = path.join(tmp, "Team");
  const seat = path.join(team, "agents", "seat");
  await mkdir(rindHome, { recursive: true });
  await mkdir(seat, { recursive: true });
  const configPath = path.join(team, ".rind", "external-tools.json");
  const writeConfig = value => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    fs.chmodSync(configPath, 0o600);
  };
  const prevHome = process.env.RIND_HOME;
  process.env.RIND_HOME = rindHome;
  const fixture = await startFixtureProvider();
  await configureFixtureHome(rindHome, fixture.baseUrl);
  const worker = new RuntimeWorker({ workspaceRoot: seat, sessionDir: path.join(tmp, "sessions") });

  const stderrLines = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = function (chunk, ...rest) {
    const text = String(chunk);
    // captured here instead of going to the test runner's output
    if (text.includes("[external-tools]")) {
      stderrLines.push(text.trim());
      return true;
    }
    return originalWrite.call(process.stderr, chunk, ...rest);
  };

  t.after(async () => {
    process.stderr.write = originalWrite;
    await worker.close();
    await fixture.close();
    if (prevHome === undefined) delete process.env.RIND_HOME;
    else process.env.RIND_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const openSession = async () => {
    const info = await worker.createConversation({ workspace_root: seat });
    const sessionId = String(info.session_id || "");
    assert.ok(sessionId, "session created");
    const container = await worker.execution.start(sessionId);
    return { sessionId, container };
  };
  const prompt = async (container, text) => {
    for await (const _event of container.runtime.runTurn({ query: text })) {
      // drain: the fixture answers every turn
    }
    return fixture.seenRequests.at(-1);
  };
  /** mtime may be coarse on some filesystems: make sure a rewrite is later. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const stateFiles = () => (fs.existsSync(externalToolWarningsDir()) ? fs.readdirSync(externalToolWarningsDir()) : []);
  const persisted = sessionId => fs.readFileSync(path.join(tmp, "sessions", sessionId, "messages.jsonl"), "utf8");
  return {
    tmp,
    team,
    seat,
    configPath,
    writeConfig,
    worker,
    stderrLines,
    openSession,
    prompt,
    settle,
    stateFiles,
    persisted,
  };
}

test("e2e: a team config with version 3 is visible in the session, on disk, and gone once fixed", async t => {
  const env = await setup(t);
  env.writeConfig({ version: 3, services: [svc()] });

  // 1) the session sees it
  const first = await env.openSession();
  const request1 = await env.prompt(first.container, "hello");
  const notice1 = notices(request1);
  assert.equal(notice1.length, 1, "exactly one notice system message");
  const systems = systemMessages(request1);
  assert.equal(notices(request1)[0], systems.find(m => m === notice1[0]));
  assert.ok(systems.indexOf(notice1[0]) > 0, "the notice comes after the main system prompt");
  const nonSystem = request1.messages.findIndex(m => m.role !== "system");
  assert.ok(request1.messages.indexOf(notice1[0]) < nonSystem, "stays inside the leading system block");
  assert.ok(String(notice1[0].content).includes(env.configPath), "names the config file");
  assert.match(String(notice1[0].content), /version must be 1 \(got 3\)/, "names the reason");
  assert.match(String(notice1[0].content), /Report this to the user\. Do not edit the config files unless the user asks you to\./);
  assert.ok(!String(notice1[0].content).includes("[external-tools]"), "no stderr prefix inside the session");
  assert.ok(first.container.tool_registry.schemas.every(schema => schema.function.name !== "alpha_ping"), "the rejected service's tool is not mounted");
  assert.ok(!env.persisted(first.sessionId).includes("external_tools_notice"), "the notice is never persisted");

  // …on stderr, once
  assert.deepEqual(env.stderrLines, [`[external-tools] skipped config ${env.configPath}: version must be 1 (got 3)`]);

  // …and on disk
  const stateFile = externalToolWarningsFile(env.configPath);
  assert.deepEqual(env.stateFiles(), [path.basename(stateFile)]);
  const record = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(record.source, env.configPath);
  assert.deepEqual(
    record.rejected.map(r => [r.code, r.actual]),
    [["file_version", { kind: "version", value: 3 }]],
  );

  // 2) an unchanged config: same bytes, same file, no new stderr
  const mtime = fs.statSync(stateFile).mtimeMs;
  const request2 = await env.prompt(first.container, "again");
  assert.deepEqual(systemMessages(request2), systems, "system block byte-identical across turns");
  assert.equal(fs.statSync(stateFile).mtimeMs, mtime, "unchanged rejections do not rewrite the state file");

  // a second session on the same broken config does not rewrite it either
  const second = await env.openSession();
  await env.prompt(second.container, "from another session");
  assert.equal(fs.statSync(stateFile).mtimeMs, mtime, "a second session sees the same file and leaves it");
  assert.equal(env.stderrLines.length, 2, "stderr still says it once per session start");

  // 3) fixed while the session runs: the notice shrinks to one line, the file goes, the tools do not appear yet
  await env.settle();
  env.writeConfig({ version: 1, services: [svc({ instructions: "Use alpha for pings." })] });
  const request3 = await env.prompt(first.container, "after the fix");
  const notice3 = notices(request3);
  assert.equal(notice3.length, 1, "the notice does not just vanish");
  assert.match(String(notice3[0].content), /^<external_tools_notice>\nThe external tool config that was rejected when this session started has been fixed\. Its tools load in a NEW session/);
  assert.equal(fs.existsSync(stateFile), false, "fixed: the state file is removed");
  assert.deepEqual(env.stateFiles(), []);
  assert.equal(env.stderrLines.length, 2, "a fixed config prints nothing new");
  assert.ok(first.container.tool_registry.schemas.every(schema => schema.function.name !== "alpha_ping"), "tools still only load in a new session, as the notice says");

  // 4) a new session is clean: no notice, tools mounted, nothing on disk
  const fresh = await env.openSession();
  const request4 = await env.prompt(fresh.container, "fresh");
  assert.equal(notices(request4).length, 0, "a fixed config shows nothing");
  assert.ok(systemMessages(request4).some(m => String(m.content).includes('<service name="alpha">')), "and mounts its service instead");
  assert.ok(fresh.container.tool_registry.schemas.some(schema => schema.function.name === "alpha_ping"));
  assert.equal(env.stderrLines.length, 2);
});

test("e2e: a rejected config that changes is re-read before the next turn", async t => {
  const env = await setup(t);
  env.writeConfig({ version: 3, services: [svc()] });
  const { container } = await env.openSession();
  await env.prompt(container, "one");
  await env.settle();
  env.writeConfig({ version: 7, services: [svc()] });
  const request = await env.prompt(container, "two");
  const notice = notices(request);
  assert.equal(notice.length, 1);
  assert.match(String(notice[0].content), /version must be 1 \(got 7\)/);
  assert.ok(!String(notice[0].content).includes("(got 3)"), "the old reason is gone");
  assert.deepEqual(
    env.stderrLines.map(line => line.replace(/.*: /, "")),
    ["version must be 1 (got 3)", "version must be 1 (got 7)"],
  );
  const record = JSON.parse(fs.readFileSync(externalToolWarningsFile(env.configPath), "utf8"));
  assert.deepEqual(record.rejected.map(r => r.actual), [{ kind: "version", value: 7 }]);
});

test("e2e: a config that was clean at startup is not re-checked", async t => {
  const env = await setup(t);
  env.writeConfig({ version: 1, services: [svc()] });
  const { container } = await env.openSession();
  const request = await env.prompt(container, "clean");
  assert.equal(notices(request).length, 0);
  assert.deepEqual(env.stderrLines, []);
  assert.equal(fs.existsSync(externalToolWarningsDir()), false, "a clean config leaves no state directory");

  await env.settle();
  env.writeConfig({ version: 5, services: [svc()] });
  const later = await env.prompt(container, "broken behind the session's back");
  assert.equal(notices(later).length, 0, "no active notice: nothing is re-checked, by design");
  assert.deepEqual(systemMessages(later), systemMessages(request), "and the system block is untouched");
  assert.deepEqual(env.stderrLines, []);
  assert.equal(fs.existsSync(externalToolWarningsDir()), false);
});

test("e2e: over-long instructions and descriptions are named in the session and on disk by length", async t => {
  const env = await setup(t);
  const instructions = "Use alpha. " + "x".repeat(2100);
  const description = "y".repeat(600);
  env.writeConfig({
    version: 1,
    services: [
      svc({ instructions }),
      svc({ name: "beta", tools: [{ name: "beta_ping", description, parameters: { type: "object", properties: {}, required: [] } }] }),
      svc({ name: "gamma", instructions: "Use gamma.", tools: [{ name: "gamma_ping", description: "gamma ping", parameters: { type: "object", properties: {}, required: [] } }] }),
    ],
  });
  const { container } = await env.openSession();
  const request = await env.prompt(container, "look");
  const content = String(notices(request)[0]?.content);
  assert.ok(content, "a notice is present");
  const systems = systemMessages(request);
  assert.ok(
    systems.indexOf(notices(request)[0]) > systems.findIndex(m => String(m.content).includes('<service name="gamma">')),
    "the notice follows the instructions of the service that did mount",
  );
  assert.match(content, /skipped service "alpha": instructions exceed 2000 chars/);
  assert.match(content, /skipped tool in service "beta": description for "beta_ping" exceeds 500 chars/);
  assert.ok(!content.includes("xxxx"), "the instructions text is not echoed");
  const record = JSON.parse(fs.readFileSync(externalToolWarningsFile(env.configPath), "utf8"));
  assert.deepEqual(
    record.rejected.map(r => [r.code, r.actual]),
    [
      // alpha: instructions too long
      ["service_instructions_too_long", { kind: "length", value: 2100 + "Use alpha. ".length, limit: 2000 }],
      // beta: its only tool is too long, so the service then has no valid tool
      ["tool_description_too_long", { kind: "length", value: 600, limit: 500 }],
      ["service_no_valid_tools", null],
    ],
  );

  await env.settle();
  env.writeConfig({ version: 1, services: [svc({ instructions: "Use alpha." }), svc({ name: "beta", tools: [{ name: "beta_ping", description: "short", parameters: { type: "object", properties: {}, required: [] } }] })] });
  const after = await env.prompt(container, "fixed?");
  assert.match(String(notices(after)[0]?.content), /has been fixed\. Its tools load in a NEW session/);
  assert.equal(fs.existsSync(externalToolWarningsFile(env.configPath)), false);
});
