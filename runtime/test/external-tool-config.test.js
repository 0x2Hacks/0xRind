import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_TOOL_NAMES,
  DefaultToolRegistry,
  ExternalTool,
  ToolSpec,
  loadExternalToolConfigSlots,
} from "../dist/index.js";

function mkWorkspace(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rind-ext-tools-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

function writeConfig(t, workspace, fileName, config, mode) {
  const file = path.join(workspace, fileName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  if (mode) fs.chmodSync(file, mode);
  return file;
}

function toolDecl(svc, leaf, extra = {}) {
  return {
    name: `${svc}_${leaf}`,
    description: `${svc} ${leaf}`,
    parameters: { type: "object", properties: {}, required: [] },
    ...extra,
  };
}

const stdioService = overrides => {
  const merged = {
    name: "alpha",
    transport: "stdio",
    command: process.execPath,
    args: [],
    tools: null,
    ...overrides,
  };
  if (!merged.tools) merged.tools = [toolDecl(merged.name, "ping")];
  return merged;
};

const httpService = overrides => ({
  name: "beta",
  transport: "http",
  base_url: "http://127.0.0.1:0",
  tools: [
    {
      name: "beta_query",
      description: "Queries the beta service",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    },
  ],
  ...overrides,
});

test("loadExternalToolConfigSlots: loads stdio+http slots, expands ${VAR}, defaults applied", t => {
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      stdioService({ env: { TOKEN: "${EXT_TOOLS_TEST_TOKEN:-fallback-token}" } }),
      httpService({ instructions: "Use beta for lookups." }),
    ],
  });
  process.env.EXT_TOOLS_TEST_TOKEN = "";
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  delete process.env.EXT_TOOLS_TEST_TOKEN;
  assert.deepEqual(loaded.warnings, []);
  assert.equal(loaded.slots.length, 2);
  const [alpha, beta] = loaded.slots;
  assert.equal(alpha.transport, "stdio");
  assert.equal(alpha.serviceName, "alpha");
  assert.equal(alpha.env.TOKEN, "fallback-token", "${VAR:-default} falls back on empty vars");
  assert.equal(alpha.timeoutMs, 30000, "default 30s timeout for config slots");
  assert.equal(alpha.maxResponseBytes, 16384, "default 16KB response cap");
  assert.equal(alpha.skill_files.length, 0, "config slots carry no skill files");
  assert.equal(beta.transport, "http");
  assert.equal(beta.instructions, "Use beta for lookups.");
  assert.ok(beta.specs("s").every(spec => spec.name.startsWith("beta_")));
});

test("loadExternalToolConfigSlots: project-level config overrides same-name slot wholesale", async t => {
  const workspace = mkWorkspace(t);
  const userConfigPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      stdioService({
        args: ["-e", "process.stdout.write(JSON.stringify({ok:true,result:{from:'user-level'}}))"],
      }),
      stdioService({ name: "gamma" }),
    ],
  });
  writeConfig(t, workspace, path.join(".rind", "external-tools.json"), {
    version: 1,
    services: [
      stdioService({
        args: ["-e", "process.stdout.write(JSON.stringify({ok:true,result:{from:'project-level'}}))"],
      }),
    ],
  });
  const loaded = loadExternalToolConfigSlots({
    userConfigPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(loaded.warnings, []);
  const names = loaded.slots.map(slot => slot.serviceName);
  assert.deepEqual(names, ["alpha", "gamma"], "override keeps user order; project-only service appended");
  const result = await loaded.slots[0].specs("s")[0].handler({});
  assert.ok(String(result).includes("project-level"), "project-level bridge won the whole-slot override");
});

test("loadExternalToolConfigSlots: mount.cwd_prefixes filters slots; unmatched workspace means zero slots", t => {
  const workspace = mkWorkspace(t);
  const other = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      stdioService({ mount: { mode: "always", cwd_prefixes: [workspace] } }),
      stdioService({
        name: "zulu",
        mount: { mode: "always", cwd_prefixes: ["/opt/other-project"] },
      }),
      stdioService({ name: "star", mount: { mode: "*" } }),
    ],
  });
  const mounted = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    mounted.slots.map(slot => slot.serviceName),
    ["alpha", "star"],
    "matching-prefix and wildcard slots mount; non-matching prefix dropped",
  );
  assert.ok(mounted.warnings.some(w => w.includes("zulu")));  const elsewhere = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: other,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    elsewhere.slots.map(slot => slot.serviceName),
    ["star"],
    "only the wildcard slot mounts for an unrelated workspace",
  );
});

test("loadExternalToolConfigSlots: naming protections (prefix, builtin collision, duplicates)", t => {
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      stdioService({
        tools: [
          { name: "noprefix", description: "x", parameters: { type: "object", properties: {} } },
          { name: "bash", description: "x", parameters: { type: "object", properties: {} } },
          { name: "update_plan", description: "x", parameters: { type: "object", properties: {} } },
          { name: "alpha_ok", description: "x", parameters: { type: "object", properties: {} } },
        ],
      }),
      stdioService({
        name: "zulu",
        tools: [
          { name: "alpha_ok", description: "dup across slots", parameters: { type: "object", properties: {} } },
          toolDecl("zulu", "ok"),
        ],
      }),
      stdioService({ name: "Bad_Name_Upper", tools: stdioService().tools }),
      stdioService({ name: "dup", tools: stdioService().tools }),
      stdioService({ name: "dup" }),
    ],
  });
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  const names = loaded.slots.flatMap(slot => slot.specs("s").map(spec => spec.name));
  assert.deepEqual(
    names,
    ["alpha_ok", "zulu_ok"],
    "the second same-name service is refused even though the first was invalid (fail-closed)",
  );
  assert.ok(
    loaded.warnings.some(w => w.includes("must be prefixed")),
    "unprefixed tool name rejected",
  );
  assert.ok(
    loaded.warnings.some(w => w.includes("collides with a builtin tool")),
    "builtin-name collisions rejected (protects refreshSystemPrompt)",
  );
  // Strict per-service prefixes make cross-slot duplicates structurally
  // impossible via config (zulu's "alpha_ok" trips the prefix rule first);
  // the final-pass dedup is defense-in-depth for loader drift, not reachable
  // from config data.
  assert.ok(
    loaded.warnings.some(w => w.includes('tool name "alpha_ok" must be prefixed "zulu_"')),
    "cross-slot name reuse intercepted by the prefix rule",
  );
  assert.ok(loaded.warnings.some(w => w.includes("name must match")));
  assert.ok(loaded.warnings.some(w => w.includes("duplicate service name")));
});

test("ExternalTool http transport: loopback mock server round-trip, auth header, truncation", async t => {
  const received = { auth: "", path: "", body: null };
  const bigPayload = "x".repeat(64 * 1024);
  const server = http.createServer((req, res) => {
    received.auth = req.headers.authorization || "";
    received.path = req.url || "";
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      received.body = JSON.parse(raw || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { echo: received.body.params.q, pad: bigPayload } }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const tool = new ExternalTool({
    transport: "http",
    serviceName: "beta",
    baseUrl: `http://127.0.0.1:${port}`,
    authEnv: "EXT_TOOLS_TEST_TOKEN",
    timeoutMs: 5000,
    maxResponseBytes: 16384,
    command: "",
    args: [],
    env: {},
    tools: [{ name: "beta_query", description: "d", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
  });
  process.env.EXT_TOOLS_TEST_TOKEN = "secret-token";
  try {
    const reply = await tool.call("sess", "beta_query", { q: "hello" }, null, null);
    assert.equal(reply.ok, true);
    assert.equal(received.auth, "Bearer secret-token", "bearer token from auth env");
    assert.equal(received.path, `/tool/beta_query`);
    assert.equal(received.body.runtime_session_id, "sess");
    // The 64KB raw reply exceeds the 16KB cap: the slot returns a bounded,
    // honest truncated shape instead of the parsed payload.
    const result = reply.result;
    assert.equal(result.truncated, true);
    assert.ok(String(result.note).includes("16384"));
    assert.ok(String(result.preview).includes("hello"), "echo payload visible in the preview");
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 16384, "reply clamped within the cap");
  } finally {
    delete process.env.EXT_TOOLS_TEST_TOKEN;
  }
});

test("ExternalTool http transport: non-loopback base URL is refused (SSRF), loader also refuses it", async t => {
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [httpService({ base_url: "http://10.1.2.3:8080" })],
  });
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.equal(loaded.slots.length, 0, "private-network base_url rejected at load time");
  assert.ok(loaded.warnings.some(w => w.includes("loopback")));

  const direct = new ExternalTool({
    transport: "http",
    serviceName: "beta",
    baseUrl: "http://10.1.2.3:8080",
    timeoutMs: 1000,
    maxResponseBytes: 16384,
    command: "",
    args: [],
    env: {},
    tools: [],
  });
  await assert.rejects(
    () => direct.call("sess", "beta_query", {}, null, null),
    /loopback/,
    "defense-in-depth: direct call() also refuses non-loopback targets",
  );
});

test("ExternalTool http transport: timeout surfaces as a clear error, ok:false passes error code", async t => {
  const server = http.createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: {} }));
    }, 500);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const tool = new ExternalTool({
    transport: "http",
    serviceName: "beta",
    baseUrl: `http://127.0.0.1:${port}`,
    timeoutMs: 80,
    maxResponseBytes: 16384,
    command: "",
    args: [],
    env: {},
    tools: [],
  });
  await assert.rejects(() => tool.call("sess", "beta_query", {}, null, null), /timed out/);

  const errServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "ENOTFOUND", message: "no such record" } }));
  });
  await new Promise(resolve => errServer.listen(0, "127.0.0.1", resolve));
  t.after(() => errServer.close());
  const errTool = new ExternalTool({
    transport: "http",
    serviceName: "beta",
    baseUrl: `http://127.0.0.1:${errServer.address().port}`,
    timeoutMs: 5000,
    maxResponseBytes: 16384,
    command: "",
    args: [],
    env: {},
    tools: [],
  });
  const reply = await errTool.call("sess", "beta_query", {}, null, null);
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, "ENOTFOUND");
  assert.equal(reply.error.message, "no such record");
});

test("ExternalTool stdio transport: short-lived bridge round-trip and ok:false contract", async t => {
  const workspace = mkWorkspace(t);
  const bridge = path.join(workspace, "bridge.js");
  fs.writeFileSync(
    bridge,
    `let raw="";process.stdin.on("data",c=>raw+=c).on("end",()=>{` +
      `const req=JSON.parse(raw);` +
      `if(req.method==="alpha_ping"){` +
      `process.stdout.write(JSON.stringify({ok:true,result:{pong:req.params.msg,runtime:req.runtimeSessionId}}));` +
      `}else if(req.method==="alpha_fail"){` +
      `process.stdout.write(JSON.stringify({ok:false,error:{code:"EINVALID",message:"bad input"}}));` +
      `}else{` +
      `process.stdout.write(JSON.stringify({ok:false,error:{code:"ENOTFOUND",message:"unknown method"}}));` +
      `}});`,
  );
  const tool = new ExternalTool({
    transport: "stdio",
    serviceName: "alpha",
    command: process.execPath,
    args: [bridge],
    env: {},
    timeoutMs: 5000,
    maxResponseBytes: 16384,
    tools: [
      { name: "alpha_ping", description: "d", parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] } },
      { name: "alpha_fail", description: "d", parameters: { type: "object", properties: {} } },
    ],
  });
  const reply = await tool.call("sess-1", "alpha_ping", { msg: "hi" }, null, null);
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { pong: "hi", runtime: "sess-1" });
  const failed = await tool.call("sess-1", "alpha_fail", {}, null, null);
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "EINVALID");
  // buildSpec converts ok:false replies into toolError results the model sees.
  const specs = tool.specs("sess-1");
  const okResult = await specs.find(spec => spec.name === "alpha_ping").handler({ msg: "x" });
  assert.match(String(okResult), /"pong":"x"/);
  const failSpec = specs.find(spec => spec.name === "alpha_fail");
  const errorResult = await failSpec.handler({});
  assert.match(String(errorResult), /bad input/);
});

test("loadExternalToolConfigSlots: corrupt/writable config degrades to warnings without throwing", t => {
  const workspace = mkWorkspace(t);
  const corrupt = writeConfig(t, workspace, "corrupt.json", null);
  fs.writeFileSync(corrupt, "{ not json at all");
  const broken = loadExternalToolConfigSlots({
    userConfigPath: corrupt,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.equal(broken.slots.length, 0);
  assert.equal(broken.warnings.length, 1);
  assert.match(broken.warnings[0], /corrupt\.json/);

  const validSibling = writeConfig(t, workspace, "mixed.json", {
    version: 1,
    services: [
      { name: "bad svc", transport: "stdio", command: "/x", tools: stdioService().tools },
      stdioService({ name: "lifecycle", lifecycle: { before: "x" } }),
      stdioService({ name: "skills", skill_files: ["/tmp/skill.md"] }),
      stdioService(),
    ],
  });
  const mixed = loadExternalToolConfigSlots({
    userConfigPath: validSibling,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(mixed.slots.map(slot => slot.serviceName), ["alpha"], "valid sibling survives broken ones");
  assert.ok(mixed.warnings.some(w => w.includes("lifecycle is reserved")));
  assert.ok(mixed.warnings.some(w => w.includes("skill_files is reserved")));

  const writable = writeConfig(
    t,
    workspace,
    "writable.json",
    { version: 1, services: [stdioService()] },
    0o666,
  );
  const refused = loadExternalToolConfigSlots({
    userConfigPath: writable,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.equal(refused.slots.length, 0);
  assert.match(refused.warnings[0], /other-writable/);
});

test("replaceExternalSpecs with main-slot names only never removes extra[] specs", t => {  const registry = new DefaultToolRegistry([
    new ToolSpec({
      name: "bash",
      description: "builtin",
      parameters: { type: "object", properties: {} },
      handler: async () => "ok",
    }),
    new ToolSpec({
      name: "delegate",
      description: "main slot tool",
      parameters: { type: "object", properties: {} },
      handler: async () => "ok",
    }),
    new ToolSpec({
      name: "alpha_ping",
      description: "extra slot tool",
      parameters: { type: "object", properties: {} },
      handler: async () => "ok",
    }),
  ]);
  // Hot-swap mirrors syncExternalTool: previousNames come from the MAIN slot
  // only, so replaceExternalSpecs must not touch extra[] names.
  registry.replaceExternalSpecs(
    ["delegate"],
    [
      new ToolSpec({
        name: "delegate",
        description: "main slot tool v2",
        parameters: { type: "object", properties: {} },
        handler: async () => "ok",
      }),
    ],
  );
  assert.ok(registry.has("delegate"), "main replacement registered");
  assert.ok(registry.has("alpha_ping"), "extra[] spec survived the main-slot hot swap");
  assert.ok(registry.has("bash"), "builtin catalog untouched");
});

test("RuntimeWorker wires config slots into the session catalog at container build", async t => {
  const { RuntimeWorker } = await import("../dist/server/worker.js");
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [stdioService({ mount: { mode: "always", cwd_prefixes: [workspace] } })],
  });
  const worker = new RuntimeWorker({
    workspaceRoot: workspace,
    sessionDir: path.join(workspace, "sessions"),
    externalToolConfigPath: configPath,
  });
  t.after(() => worker.close().catch(() => {}));
  const info = await worker.createConversation({ workspace_root: workspace });
  const sessionId = String(info.session_id || "");
  assert.ok(sessionId, "session created");
  const container = await worker.execution.start(sessionId);
  const extras = worker.execution.extraToolSlots(sessionId);
  assert.equal(extras.length, 1, "config slot mounted for the matching workspace");
  assert.equal(extras[0].serviceName, "alpha");
  const specNames = container.tool_registry.schemas.map(schema => schema.function.name);
  assert.ok(specNames.includes("alpha_ping"), "extra[] tool schema reached the session catalog");
  assert.ok(specNames.includes("bash"), "builtin catalog intact alongside extra[]");
  // The main slot stays untouched: no bridge configured here.
  assert.equal(worker.execution.externalTool(sessionId), null);
});
