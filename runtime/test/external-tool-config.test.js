import test, { after, before } from "node:test";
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
  checkExternalToolConfig,
  defaultExternalToolConfigPath,
  externalToolWarningsFile,
  loadExternalToolConfigSlots,
  reservedExternalToolNames,
  resolveRindHome,
} from "../dist/index.js";

// Two tests build a real session through a RuntimeWorker, and a rejected config
// makes that leave a reminder file under the rind home, which the runtime takes
// from RIND_HOME. Point it at a temporary directory for the whole file, so a
// test run never puts a file in the real home. Every load and check in this
// file names its user config path itself, so nothing else reads the home.
// `startingHome` is read before the hook runs; the reminder test below checks it.
const startingHome = resolveRindHome();
let isolatedHome = "";
let homeBefore;
before(() => {
  isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "rind-ext-tools-home-"));
  homeBefore = process.env.RIND_HOME;
  process.env.RIND_HOME = isolatedHome;
});
after(() => {
  if (homeBefore === undefined) delete process.env.RIND_HOME;
  else process.env.RIND_HOME = homeBefore;
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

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
  const sibling = workspace + "-sibling"; // NOT under workspace: prefix boundary
  fs.mkdirSync(sibling, { recursive: true });
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      stdioService({ mount: { mode: "always", cwd_prefixes: [workspace] } }),
      stdioService({
        name: "zulu",
        mount: { mode: "always", cwd_prefixes: ["/opt/other-project"] },
      }),
      stdioService({ name: "sibl", mount: { mode: "always", cwd_prefixes: [workspace + "-"] } }),
      stdioService({ name: "star", mount: { mode: "*" } }),
      stdioService({ name: "rooted", mount: { mode: "always", cwd_prefixes: ["/"] } }),
    ],
  });
  const mounted = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    mounted.slots.map(slot => slot.serviceName),
    ["alpha", "star", "rooted"],
    "matching-prefix, wildcard, and root-prefix slots mount",
  );
  assert.ok(mounted.warnings.some(w => w.includes("zulu")));
  // D2 regression: a prefix of "<workspace>-" must not mount "<workspace>",
  // and a prefix of "<workspace>" must not mount "<workspace>-sibling"
  // (path-segment boundary, not a raw startsWith).
  const forSibling = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: sibling,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    forSibling.slots.map(slot => slot.serviceName),
    ["star", "rooted"],
    "sibling directory must not match the workspace prefix",
  );
  assert.ok(forSibling.warnings.some(w => w.includes("sibl")));
  const elsewhere = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: other,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    elsewhere.slots.map(slot => slot.serviceName),
    ["star", "rooted"],
    "only wildcard and root-prefix slots mount for an unrelated workspace",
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

test("replaceExternalSpecs with main-slot names only never removes extra[] specs", t => {
  const registry = new DefaultToolRegistry([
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

test("loadExternalToolConfigSlots: reservedToolNames (main-slot bridge names) drop colliding slots", t => {
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      {
        name: "agent",
        transport: "stdio",
        command: "/bin/true",
        tools: [toolDecl("agent", "management")], // "agent_management": bridge collision
      },
      stdioService(),
    ],
  });
  // Without the reserved set (legacy call shape) the slot still mounts.
  const legacy = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(legacy.slots.map(slot => slot.serviceName), ["agent", "alpha"]);
  // With the main-slot names reserved, the colliding slot degrades to warnings
  // instead of reaching the registry (which throws on duplicate names).
  const guarded = loadExternalToolConfigSlots({
    userConfigPath: configPath,
    workspaceRoot: workspace,
    builtinToolNames: BUILTIN_TOOL_NAMES,
    reservedToolNames: new Set([...BUILTIN_TOOL_NAMES, "agent_management", "delegate", "report"]),
  });
  assert.deepEqual(
    guarded.slots.map(slot => slot.serviceName),
    ["alpha"],
    "colliding slot skipped, healthy slot survives",
  );
  assert.ok(
    guarded.warnings.some(w => w.includes('tool name "agent_management" collides with a reserved main-slot tool')),
  );
});

test("RuntimeWorker: config slot colliding with the main-slot bridge tool degrades, bridge tool stays single", async t => {
  const { RuntimeWorker } = await import("../dist/server/worker.js");
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "user-config.json", {
    version: 1,
    services: [
      {
        name: "agent",
        transport: "stdio",
        command: "/bin/true",
        tools: [toolDecl("agent", "management")], // would duplicate agent_management
      },
    ],
  });
  const worker = new RuntimeWorker({
    workspaceRoot: workspace,
    sessionDir: path.join(workspace, "sessions"),
    externalToolConfigPath: configPath,
  });
  t.after(() => worker.close().catch(() => {}));
  const bridge = {
    command: "/bin/true",
    args: [],
    env: {},
    tools: [
      { name: "agent_management", description: "bridge tool", parameters: { type: "object", properties: {} } },
    ],
  };
  const info = await worker.createConversation({ workspace_root: workspace, external_tools: bridge });
  const sessionId = String(info.session_id || "");
  const container = await worker.execution.start(sessionId);
  const specNames = container.tool_registry.schemas.map(schema => schema.function.name);
  assert.equal(
    specNames.filter(name => name === "agent_management").length,
    1,
    "bridge main-slot tool present exactly once",
  );
  assert.equal(worker.execution.extraToolSlots(sessionId).length, 0, "colliding config slot dropped");
  assert.ok(worker.execution.externalTool(sessionId) !== null, "main slot untouched");
});

test("RuntimeWorker: a rejected config leaves its reminder under this file's temporary home, never under the one the process started with", async t => {
  const { RuntimeWorker } = await import("../dist/server/worker.js");
  const workspace = mkWorkspace(t);
  const configPath = writeConfig(t, workspace, "reminder-config.json", {
    version: 1,
    services: [
      {
        name: "agent",
        transport: "stdio",
        command: "/bin/true",
        tools: [toolDecl("agent", "management")], // collides with the bridge, so it is rejected
      },
    ],
  });
  const worker = new RuntimeWorker({
    workspaceRoot: workspace,
    sessionDir: path.join(workspace, "sessions"),
    externalToolConfigPath: configPath,
  });
  t.after(() => worker.close().catch(() => {}));
  const bridge = {
    command: "/bin/true",
    args: [],
    env: {},
    tools: [
      { name: "agent_management", description: "bridge tool", parameters: { type: "object", properties: {} } },
    ],
  };
  const info = await worker.createConversation({ workspace_root: workspace, external_tools: bridge });
  await worker.execution.start(String(info.session_id || ""));
  assert.deepEqual(
    fs.readdirSync(path.join(isolatedHome, "external-tools-warnings")),
    [path.basename(externalToolWarningsFile(configPath, isolatedHome))],
    "one reminder, under the temporary home",
  );
  assert.ok(!fs.existsSync(externalToolWarningsFile(configPath, startingHome)), "none under the home the process started with");
});

test("http transport ignores proxy env: loopback call reaches the server with HTTP_PROXY set", async t => {
  const toolHits = [];
  const toolServer = http.createServer((req, res) => {
    toolHits.push(req.url);
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { from: "tool-server", direct: true } }));
    });
  });
  await new Promise(resolve => toolServer.listen(0, "127.0.0.1", resolve));
  t.after(() => toolServer.close());
  const proxyEvents = [];
  const proxy = http.createServer((req, res) => {
    proxyEvents.push("request " + req.url);
    res.writeHead(502);
    res.end();
  });
  proxy.on("connect", (req, socket) => {
    proxyEvents.push("CONNECT " + req.url);
    socket.destroy();
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const port = toolServer.address().port;

  const { configureHttpDispatcher } = await import("../dist/infrastructure/http-dispatcher.js");
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  delete process.env.no_proxy;
  delete process.env.NO_PROXY;
  configureHttpDispatcher({ force: true });
  t.after(() => {
    delete process.env.HTTP_PROXY;
    configureHttpDispatcher({ force: true });
  });

  const tool = new ExternalTool({
    transport: "http",
    serviceName: "beta",
    baseUrl: `http://127.0.0.1:${port}`,
    authEnv: "AUDIT_D1_TOKEN",
    timeoutMs: 5000,
    maxResponseBytes: 16384,
    command: "",
    args: [],
    env: {},
    tools: [{ name: "beta_query", description: "d", parameters: { type: "object", properties: { q: { type: "string" } } } }],
  });
  process.env.AUDIT_D1_TOKEN = "must-stay-local";
  try {
    const reply = await tool.call("sess", "beta_query", { q: "direct" }, null, null);
    assert.equal(reply.ok, true, "call succeeds through the direct connection");
    assert.deepEqual(
      proxyEvents,
      [],
      "proxy must see nothing: no CONNECT tunnel, no request, no token leak",
    );
    assert.equal(toolHits.length, 1, "tool server reached directly");
  } finally {
    delete process.env.AUDIT_D1_TOKEN;
  }
});

test("http transport: oversized non-2xx never masquerades as ok:true; redirect refused; byte cap holds for CJK", async t => {
  // (a) HTTP 500 with a 20KB plain-text body: must reject, not wrap ok:true.
  const bigServer = http.createServer((req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("e".repeat(20 * 1024));
  });
  await new Promise(resolve => bigServer.listen(0, "127.0.0.1", resolve));
  t.after(() => bigServer.close());
  const mkTool = (serverPort, cap = 16384) =>
    new ExternalTool({
      transport: "http",
      serviceName: "beta",
      baseUrl: `http://127.0.0.1:${serverPort}`,
      timeoutMs: 5000,
      maxResponseBytes: cap,
      command: "",
      args: [],
      env: {},
      tools: [{ name: "beta_query", description: "d", parameters: { type: "object", properties: {} } }],
    });
  await assert.rejects(() => mkTool(bigServer.address().port).call("s", "beta_query", {}, null, null), /HTTP 500/);

  // (b) HTTP 500 with an oversized ok:false JSON body: still an error, never ok:true.
  const bigErrServer = http.createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "EBOOM", message: "x".repeat(20 * 1024) } }));
  });
  await new Promise(resolve => bigErrServer.listen(0, "127.0.0.1", resolve));
  t.after(() => bigErrServer.close());
  await assert.rejects(() => mkTool(bigErrServer.address().port).call("s", "beta_query", {}, null, null), /HTTP 500/);

  // (c) HTTP 500 with a small ok:false JSON body: the error contract passes through.
  const errServer = http.createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "ENOENT", message: "missing" } }));
  });
  await new Promise(resolve => errServer.listen(0, "127.0.0.1", resolve));
  t.after(() => errServer.close());
  const errReply = await mkTool(errServer.address().port).call("s", "beta_query", {}, null, null);
  assert.equal(errReply.ok, false);
  assert.equal(errReply.error.code, "ENOENT");

  // (d) 2xx oversized CJK payload: preview truncation is byte-based, never
  // exceeding the configured cap even when .slice() would explode it 3x.
  const cjkServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { text: "中".repeat(16 * 1024) } }));
  });
  await new Promise(resolve => cjkServer.listen(0, "127.0.0.1", resolve));
  t.after(() => cjkServer.close());
  const cjkReply = await mkTool(cjkServer.address().port).call("s", "beta_query", {}, null, null);
  assert.equal(cjkReply.ok, true);
  assert.equal(cjkReply.result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(cjkReply), "utf8") <= 16384, "serialized reply stays under the byte cap");
  assert.ok(Buffer.byteLength(String(cjkReply.result.preview), "utf8") <= 8192);

  // (e) Redirects are refused outright (parity with fetch redirect:"error").
  const redirectServer = http.createServer((req, res) => {
    res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
    res.end();
  });
  await new Promise(resolve => redirectServer.listen(0, "127.0.0.1", resolve));
  t.after(() => redirectServer.close());
  await assert.rejects(
    () => mkTool(redirectServer.address().port).call("s", "beta_query", {}, null, null),
    /redirects are not allowed/,
  );
});

test("stdio transport: oversized ok:false contract stays an error, bounded under the cap", async t => {
  const workspace = mkWorkspace(t);
  const bridge = path.join(workspace, "bridge.js");
  fs.writeFileSync(
    bridge,
    `let raw="";process.stdin.on("data",c=>raw+=c).on("end",()=>{` +
      `process.stdout.write(JSON.stringify({ok:false,error:{code:"EBIG",message:"报错".repeat(12*1024)}}));` +
      `});`,
  );
  const tool = new ExternalTool({
    transport: "stdio",
    serviceName: "alpha",
    command: process.execPath,
    args: [bridge],
    env: {},
    timeoutMs: 5000,
    maxResponseBytes: 16384,
    tools: [{ name: "alpha_ping", description: "d", parameters: { type: "object", properties: {} } }],
  });
  const reply = await tool.call("sess", "alpha_ping", {}, null, null);
  assert.equal(reply.ok, false, "oversized error must not be disguised as ok:true");
  assert.equal(reply.error.code, "EBIG");
  assert.ok(reply.error.message.includes("[message truncated"));
  assert.ok(Buffer.byteLength(JSON.stringify(reply), "utf8") <= 16384, "bounded reply stays under the byte cap");
});

// ===== Ancestor discovery (team-repo layouts) =====

const writeLayer = (dir, services) => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "external-tools.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, services }));
  return file;
};

test("ancestors: <Team>/.rind config is inherited by <Team>/agents/<seat> workspaces", t => {
  const root = mkWorkspace(t);
  const team = path.join(root, "TeamA");
  const seat = path.join(team, "agents", "eng-1");
  fs.mkdirSync(seat, { recursive: true });
  writeLayer(path.join(team, ".rind"), [stdioService()]);
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: path.join(root, "user-config.json"),
    workspaceRoot: seat,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    loaded.slots.map(slot => slot.serviceName),
    ["alpha"],
    "team-root config mounts for the seat workspace without cwd_prefixes",
  );
  assert.deepEqual(loaded.warnings, []);
});

test("ancestors: multi-layer merge is outer->inner with innermost-wins slot replacement", t => {
  const root = mkWorkspace(t);
  const t3 = path.join(root, "Timing3");
  const mid = path.join(t3, "prod_team");
  const seat = path.join(mid, "agents", "main-agent");
  fs.mkdirSync(seat, { recursive: true });
  writeLayer(path.join(t3, ".rind"), [
    stdioService({ tools: [toolDecl("alpha", "a")] }),
    stdioService({ name: "gamma" }),
  ]);
  writeLayer(path.join(mid, ".rind"), [
    stdioService({ tools: [toolDecl("alpha", "mid")] }),
  ]);
  writeLayer(path.join(seat, ".rind"), [
    stdioService({ tools: [toolDecl("alpha", "b")] }),
    stdioService({ name: "beta" }),
  ]);
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: null,
    workspaceRoot: seat,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    loaded.slots.map(slot => slot.serviceName),
    ["alpha", "gamma", "beta"],
    "innermost alpha replaces outer slots wholesale; unrelated services coexist in first-seen order",
  );
  const alphaTools = loaded.slots.find(slot => slot.serviceName === "alpha").specs("s").map(spec => spec.name);
  assert.deepEqual(alphaTools, ["alpha_b"], "innermost layer's tool set wins (a and mid gone)");
});

test("ancestors: cwd_prefixes gate per-seat mounting with warnings for misses", t => {
  const root = mkWorkspace(t);
  const team = path.join(root, "TeamB");
  const seat = path.join(team, "agents", "seat1");
  const special = path.join(team, "agents", "special");
  fs.mkdirSync(seat, { recursive: true });
  fs.mkdirSync(special, { recursive: true });
  writeLayer(path.join(team, ".rind"), [
    stdioService({ name: "open" }),
    stdioService({ name: "gated", mount: { mode: "always", cwd_prefixes: [special] } }),
  ]);
  const atSeat = loadExternalToolConfigSlots({
    userConfigPath: null,
    workspaceRoot: seat,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(atSeat.slots.map(slot => slot.serviceName), ["open"], "unmatched ancestor cwd_prefixes do not mount");
  assert.ok(atSeat.warnings.some(w => w.includes('"gated"') && w.includes("cwd_prefixes")));
  const atSpecial = loadExternalToolConfigSlots({
    userConfigPath: null,
    workspaceRoot: special,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(
    atSpecial.slots.map(slot => slot.serviceName),
    ["open", "gated"],
    "matching seat mounts the gated service",
  );
});

test("ancestors: userConfigPath inside the walked tree is loaded exactly once", t => {
  const root = mkWorkspace(t);
  const seat = path.join(root, "projects", "seat");
  fs.mkdirSync(seat, { recursive: true });
  // User-level config sits at <root>/.rind/external-tools.json (RIND_HOME under
  // the walk). It carries one broken tool (produces a warning) and one good one:
  // if the ancestor walk re-loaded it, the warning would appear twice.
  const userConfigPath = writeLayer(path.join(root, ".rind"), [
    stdioService({
      tools: [
        { name: "noprefix_tool", description: "x", parameters: { type: "object", properties: {} } },
        toolDecl("alpha", "ok"),
      ],
    }),
  ]);
  const loaded = loadExternalToolConfigSlots({
    userConfigPath,
    workspaceRoot: seat,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  const prefixWarnings = loaded.warnings.filter(w => w.includes("noprefix_tool"));
  assert.equal(prefixWarnings.length, 1, `user config parsed exactly once (warnings: ${JSON.stringify(loaded.warnings)})`);
  assert.deepEqual(loaded.slots.map(slot => slot.serviceName), ["alpha"]);
});

test("ancestors: broken layer is skipped without blocking other layers", t => {
  const root = mkWorkspace(t);
  const team = path.join(root, "TeamC");
  const seat = path.join(team, "agents", "seat");
  fs.mkdirSync(seat, { recursive: true });
  fs.mkdirSync(path.join(team, ".rind"), { recursive: true });
  fs.writeFileSync(path.join(team, ".rind", "external-tools.json"), "{ this is not json");
  writeLayer(path.join(seat, ".rind"), [stdioService({ name: "delta" })]);
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: null,
    workspaceRoot: seat,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(loaded.slots.map(slot => slot.serviceName), ["delta"], "seat layer survives broken parent layer");
  assert.ok(loaded.warnings.some(w => w.includes(path.join(team, ".rind", "external-tools.json"))));
  assert.equal(loaded.warnings.length, 1, "exactly one warning (the broken team layer)");
});

test("ancestors: the real HOME layer never leaks into project discovery", t => {
  const root = mkWorkspace(t);
  const fakeHome = path.join(root, "home");
  const seat = path.join(fakeHome, "projects", "seat");
  fs.mkdirSync(seat, { recursive: true });
  writeLayer(path.join(fakeHome, ".rind"), [stdioService({ name: "homemark" })]);
  writeLayer(path.join(fakeHome, "projects", ".rind"), [stdioService({ name: "projmark" })]);
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome; // os.homedir() follows $HOME on posix
  try {
    // userConfigPath null (test scenario): the home layer must be skipped entirely.
    const isolated = loadExternalToolConfigSlots({
      userConfigPath: null,
      workspaceRoot: seat,
      builtinToolNames: BUILTIN_TOOL_NAMES,
    });
    assert.deepEqual(
      isolated.slots.map(slot => slot.serviceName),
      ["projmark"],
      "home layer skipped; intermediate project layer still loads",
    );
    // Custom userConfigPath elsewhere: home layer is still treated as user territory.
    const custom = loadExternalToolConfigSlots({
      userConfigPath: path.join(root, "elsewhere", "external-tools.json"),
      workspaceRoot: seat,
      builtinToolNames: BUILTIN_TOOL_NAMES,
    });
    assert.deepEqual(custom.slots.map(slot => slot.serviceName), ["projmark"]);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});

test("ancestors: a symlinked layer resolving to userConfigPath is skipped (canonical dedup)", t => {
  const root = mkWorkspace(t);
  const seat = path.join(root, "projects", "seat");
  fs.mkdirSync(seat, { recursive: true });
  const userConfigPath = writeLayer(path.join(root, ".rind"), [
    stdioService({
      tools: [
        { name: "noprefix_tool", description: "x", parameters: { type: "object", properties: {} } },
        toolDecl("alpha", "ok"),
      ],
    }),
  ]);
  // The seat layer is a symlink to the user config: same canonical file.
  fs.mkdirSync(path.join(seat, ".rind"), { recursive: true });
  fs.symlinkSync(userConfigPath, path.join(seat, ".rind", "external-tools.json"));
  // A real sibling layer must still load normally.
  writeLayer(path.join(root, "projects", ".rind"), [stdioService({ name: "midmark" })]);
  const loaded = loadExternalToolConfigSlots({
    userConfigPath,
    workspaceRoot: seat,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.equal(loaded.warnings.filter(w => w.includes("noprefix_tool")).length, 1, "symlink layer not double-parsed");
  assert.deepEqual(
    loaded.slots.map(slot => slot.serviceName),
    ["alpha", "midmark"],
    "canonical-equal symlink layer skipped; real layers intact",
  );
});

test("ancestors: discovery stops at the 64-level depth cap with a warning", t => {
  const root = mkWorkspace(t);
  let deep = path.join(root, ".rind");
  fs.mkdirSync(deep, { recursive: true });
  writeLayer(deep, [stdioService({ name: "toplayer" })]);
  deep = root;
  for (let i = 0; i < 70; i++) {
    deep = path.join(deep, "d");
    fs.mkdirSync(deep, { recursive: true });
  }
  const loaded = loadExternalToolConfigSlots({
    userConfigPath: null,
    workspaceRoot: deep,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.equal(loaded.slots.length, 0, "team layer beyond the cap is not discovered");
  assert.ok(loaded.warnings.some(w => w.includes("ancestor discovery stopped after 64 levels")));
});

// ===== Local pre-call schema validation + upstream error extras (buildSpec hardening) =====

test("buildSpec: local INVALID_ARGS pre-check blocks bad args before any upstream traffic", async t => {
  const workspace = mkWorkspace(t);
  const marker = path.join(workspace, "marker.txt");
  const bridge = path.join(workspace, "bridge.cjs");
  fs.writeFileSync(
    bridge,
    "const fs=require('node:fs');" +
      `fs.appendFileSync(process.env.MARKER, "hit\\n");` +
      "let raw='';process.stdin.on('data',c=>raw+=c).on('end',()=>{" +
      "const req=JSON.parse(raw);" +
      `if(req.method==="alpha_query"){` +
      "process.stdout.write(JSON.stringify({ok:true,result:{echo:req.params}}));" +
      `}else if(req.method==="alpha_err"){` +
      'process.stdout.write(JSON.stringify({ok:false,error:{code:"INVALID_PARAM",message:"bad params",allowed_params:["id","compare_with"],legal_methods:["sreg_list","sreg_show"],hint:"用 sreg_list 核对 id"}}));' +
      `}else if(req.method==="alpha_bigerr"){` +
      'process.stdout.write(JSON.stringify({ok:false,error:{code:"E_BIG",message:"m",hint:"x".repeat(4096),detail:{blob:"y".repeat(4096)}}}));' +
      `}else{` +
      'process.stdout.write(JSON.stringify({ok:false,error:{code:"ENOTFOUND",message:"unknown method"}}));' +
      "}});",
  );
  const tool = new ExternalTool({
    transport: "stdio",
    serviceName: "alpha",
    command: process.execPath,
    args: [bridge],
    env: { MARKER: marker },
    timeoutMs: 5000,
    maxResponseBytes: 65536,
    tools: [
      {
        name: "alpha_query",
        description: "d",
        parameters: {
          type: "object",
          properties: {
            q: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 15 },
            status: { type: "string", enum: ["active", "archived"] },
            flag: { type: "boolean" },
          },
          required: ["q"],
          additionalProperties: false,
        },
      },
      { name: "alpha_err", description: "d", parameters: { type: "object", properties: {}, required: [] } },
      { name: "alpha_bigerr", description: "d", parameters: { type: "object", properties: {}, required: [] } },
    ],
  });
  const specs = tool.specs("sess-1");
  const query = specs.find(spec => spec.name === "alpha_query");
  const markerAbsent = () => assert.ok(!fs.existsSync(marker), "upstream must not be invoked on local rejection");

  // required missing
  const r1 = await query.handler({ limit: 3 });
  assert.match(String(r1), /INVALID_ARGS/);
  assert.ok(String(r1).includes('missing required parameter \\"q\\"'), String(r1));
  markerAbsent();

  // additionalProperties: false unknown key + allowed list
  const r2 = await query.handler({ q: "x", bogus: 1 });
  assert.match(String(r2), /INVALID_ARGS/);
  assert.ok(String(r2).includes('unknown parameter(s) \\"bogus\\"'), String(r2));
  assert.ok(String(r2).includes('allowed: [\\"q\\", \\"limit\\", \\"status\\", \\"flag\\"]'), String(r2));
  markerAbsent();

  // enum violation
  const r3 = await query.handler({ q: "x", status: "deleted" });
  assert.match(String(r3), /INVALID_ARGS/);
  const r3Text = String(r3);
  assert.ok(r3Text.includes('must be one of') && r3Text.includes('active') && r3Text.includes('archived'), r3Text);
  markerAbsent();

  // minimum / maximum / integer
  const r4 = await query.handler({ q: "x", limit: 0 });
  assert.ok(String(r4).includes('\\"limit\\" must be >= 1'), String(r4));
  markerAbsent();
  const r5 = await query.handler({ q: "x", limit: 99 });
  assert.ok(String(r5).includes('\\"limit\\" must be <= 15'), String(r5));
  markerAbsent();
  const r6 = await query.handler({ q: "x", limit: 1.5 });
  assert.ok(String(r6).includes('\\"limit\\" must be of type \\"integer\\"'), String(r6));
  markerAbsent();

  // declared type mismatch
  const r7 = await query.handler({ q: "x", flag: "yes" });
  assert.ok(String(r7).includes('\\"flag\\" must be of type \\"boolean\\"'), String(r7));
  markerAbsent();

  // multiple problems in one bounded message
  const r8 = await query.handler({ limit: 0, extra: 1 });
  assert.ok(String(r8).includes('missing required parameter \\"q\\"'), String(r8));
  assert.ok(String(r8).includes('unknown parameter(s) \\"extra\\"'), String(r8));
  assert.ok(String(r8).includes('must be >= 1'), String(r8));
  assert.ok(String(r8).length <= 700, "combined message stays bounded");
  markerAbsent();

  // positive control: valid args reach the upstream exactly once
  const okResult = await query.handler({ q: "ok", limit: 5, status: "active", flag: true });
  assert.match(String(okResult), /"echo"/);
  assert.ok(fs.existsSync(marker), "valid args reach the upstream");
  assert.equal(fs.readFileSync(marker, "utf8").split("\n").filter(Boolean).length, 1, "exactly one upstream call");

  // upstream corrective extras are forwarded in the error message
  const errSpec = specs.find(spec => spec.name === "alpha_err");
  const r9 = await errSpec.handler({});
  assert.match(String(r9), /bad params/);
  assert.match(String(r9), /allowed_params/);
  assert.match(String(r9), /legal_methods/);
  assert.match(String(r9), /用 sreg_list 核对 id/);
  assert.match(String(r9), /INVALID_PARAM/, "upstream code becomes error_type");

  // oversized extras are hard-bounded
  const bigSpec = specs.find(spec => spec.name === "alpha_bigerr");
  const r10 = await bigSpec.handler({});
  const r10Text = String(r10);
  assert.match(r10Text, /extra fields truncated/);
  assert.ok(Buffer.byteLength(r10Text, "utf8") < 1200, `oversized extras stay bounded (got ${Buffer.byteLength(r10Text, "utf8")}B)`);
  assert.ok(!r10Text.includes("y".repeat(500)), "no raw blob leaks into the context");
});

test("loadExternalToolConfigSlots: constraint keywords (enum/min/max/additionalProperties) survive the loader", t => {
  const workspace = mkWorkspace(t);
  const userConfigPath = writeConfig(t, workspace, "user.json", {
    version: 1,
    services: [
      {
        name: "alpha",
        command: process.execPath,
        args: [],
        tools: [
          {
            name: "alpha_query",
            description: "d",
            parameters: {
              type: "object",
              properties: {
                limit: { type: "integer", minimum: 1, maximum: 15 },
                status: { type: "string", enum: ["active", "archived"] },
              },
              required: ["status"],
              additionalProperties: false,
            },
          },
        ],
      },
    ],
  });
  const loaded = loadExternalToolConfigSlots({
    userConfigPath,
    workspaceRoot: null,
    builtinToolNames: BUILTIN_TOOL_NAMES,
  });
  assert.deepEqual(loaded.warnings, []);
  const parameters = loaded.slots[0].tools[0].parameters;
  assert.equal(parameters.additionalProperties, false);
  assert.deepEqual(parameters.required, ["status"]);
  assert.deepEqual(parameters.properties.limit.minimum, 1);
  assert.deepEqual(parameters.properties.limit.maximum, 15);
  assert.deepEqual(parameters.properties.status.enum, ["active", "archived"]);
});

// ===== Structured issues: rejected vs note, redacted `actual`, `sources` =====

const loadOnly = (file, workspaceRoot = null) =>
  loadExternalToolConfigSlots({ userConfigPath: file, workspaceRoot, builtinToolNames: BUILTIN_TOOL_NAMES });

test("issues: file_version reports the actual number and nothing else loads", t => {
  const workspace = mkWorkspace(t);
  const file = writeConfig(t, workspace, "v5.json", { version: 5, services: [stdioService()] });
  const loaded = loadOnly(file);
  assert.deepEqual(loaded.slots, []);
  assert.equal(loaded.rejected.length, 1);
  const [issue] = loaded.rejected;
  assert.equal(issue.kind, "rejected");
  assert.equal(issue.code, "file_version");
  assert.equal(issue.source, file);
  assert.equal(issue.service, null);
  assert.equal(issue.tool, null);
  assert.equal(issue.expected, "version == 1");
  assert.deepEqual(issue.actual, { kind: "version", value: 5 });
  assert.equal(issue.message, `[external-tools] skipped config ${file}: version must be 1 (got 5)`);
  assert.deepEqual(loaded.notes, []);
  assert.deepEqual(loaded.sources, [file]);
  assert.deepEqual(loaded.warnings, [issue.message], "stderr is the issue's own line");
});

test("issues: file-level checks are split so each names what is wrong", t => {
  const workspace = mkWorkspace(t);
  const expect = (name, config, code, reason, actual) => {
    const file = writeConfig(t, workspace, name, config);
    const loaded = loadOnly(file);
    assert.equal(loaded.rejected.length, 1, name);
    const [issue] = loaded.rejected;
    assert.equal(issue.code, code, name);
    assert.equal(issue.message, `[external-tools] skipped config ${file}: ${reason}`, name);
    assert.deepEqual(issue.actual, actual, name);
  };
  expect("array.json", [], "file_not_object", "config must be a JSON object (got array)", { kind: "type", value: "array" });
  expect("services-object.json", { version: 1, services: {} }, "file_services_not_array", "services must be an array (got object)", { kind: "type", value: "object" });
  expect("services-missing.json", { version: 1 }, "file_services_not_array", "services must be an array (got undefined)", { kind: "type", value: "undefined" });
  expect("version-missing.json", { services: [] }, "file_version", "version must be 1 (got undefined)", { kind: "type", value: "undefined" });
  expect("version-string.json", { version: "1", services: [] }, "file_version", 'version must be 1 (got string "1")', { kind: "identifier", value: "1" });
  expect("version-odd.json", { version: "not a version, just long text with spaces", services: [] }, "file_version", "version must be 1 (got string)", { kind: "type", value: "string" });
});

test("issues: unusable config files get a file-level code without echoing content", t => {
  const workspace = mkWorkspace(t);
  const corrupt = path.join(workspace, "corrupt.json");
  fs.writeFileSync(corrupt, '{"version": 1, "services": [ DOCUMENT_TEXT_THAT_MUST_NOT_LEAK ]}');
  const [unparseable] = loadOnly(corrupt).rejected;
  assert.equal(unparseable.code, "file_unparseable");
  assert.deepEqual(unparseable.actual, { kind: "error", value: "SyntaxError" });
  assert.ok(!JSON.stringify(unparseable).includes("DOCUMENT_TEXT"), "no document text in the structured issue");

  const writable = writeConfig(t, workspace, "writable.json", { version: 1, services: [stdioService()] }, 0o666);
  const [worldWritable] = loadOnly(writable).rejected;
  assert.equal(worldWritable.code, "file_world_writable");
  assert.equal(worldWritable.actual, null);
  assert.equal(worldWritable.message, `[external-tools] skipped config ${writable}: config file must not be other-writable (chmod 600)`);

  const directory = path.join(workspace, "directory.json");
  fs.mkdirSync(directory);
  const [notRegular] = loadOnly(directory).rejected;
  assert.equal(notRegular.code, "file_not_regular");
  assert.equal(notRegular.message, `[external-tools] skipped config ${directory}: not a regular file`);

  const locked = writeConfig(t, workspace, "locked.json", { version: 1, services: [stdioService()] });
  fs.chmodSync(locked, 0o000);
  const unreadable = loadOnly(locked);
  fs.chmodSync(locked, 0o600);
  const [noAccess] = unreadable.rejected;
  assert.equal(noAccess.code, "file_unreadable");
  assert.deepEqual(noAccess.actual, { kind: "error", value: "EACCES" });
  assert.deepEqual(unreadable.sources, [locked], "a file that exists but cannot be read is still a source to re-check");
});

test("issues: directory gating and the depth cap are notes, never rejections", t => {
  const workspace = mkWorkspace(t);
  const elsewhere = mkWorkspace(t);
  const file = writeConfig(t, workspace, "gated.json", {
    version: 1,
    services: [stdioService({ name: "gated", mount: { mode: "always", cwd_prefixes: [elsewhere] } })],
  });
  const gated = loadOnly(file, workspace);
  assert.deepEqual(gated.slots, []);
  assert.deepEqual(gated.rejected, [], "a gated service is expected behaviour, not a failure");
  assert.equal(gated.notes.length, 1);
  assert.equal(gated.notes[0].code, "service_not_mounted");
  assert.equal(gated.notes[0].service, "gated");
  assert.equal(gated.notes[0].source, file);
  assert.match(gated.notes[0].message, /"gated" not mounted/);

  let deep = workspace;
  for (let i = 0; i < 70; i++) {
    deep = path.join(deep, "d");
    fs.mkdirSync(deep, { recursive: true });
  }
  const capped = loadOnly(null, deep);
  assert.deepEqual(capped.rejected, []);
  assert.equal(capped.notes.length, 1);
  assert.equal(capped.notes[0].code, "ancestor_depth_cap");
  assert.match(capped.notes[0].message, /stopped after 64 levels/);
});

test("issues: limit breaches carry lengths, never the text that was too long", t => {
  const workspace = mkWorkspace(t);
  const instructionsMarker = "INSTRUCTIONS_SECRET_" + "x".repeat(2100);
  const descriptionMarker = "DESCRIPTION_SECRET_" + "y".repeat(600);
  const file = writeConfig(t, workspace, "long.json", {
    version: 1,
    services: [
      stdioService({ name: "wordy", instructions: instructionsMarker }),
      stdioService({ name: "alpha", tools: [toolDecl("alpha", "ping", { description: descriptionMarker })] }),
    ],
  });
  const loaded = loadOnly(file);
  const byCode = new Map(loaded.rejected.map(issue => [issue.code, issue]));
  assert.equal(byCode.size, 3);
  assert.equal(byCode.get("service_no_valid_tools").service, "alpha", "the service then falls to the no-valid-tools check");
  const instructions = byCode.get("service_instructions_too_long");
  assert.equal(instructions.service, "wordy");
  assert.equal(instructions.expected, "instructions <= 2000 chars");
  assert.equal(instructions.actual.kind, "length");
  assert.equal(instructions.actual.limit, 2000);
  assert.equal(instructions.actual.value, instructionsMarker.length);
  const description = byCode.get("tool_description_too_long");
  assert.equal(description.service, "alpha");
  assert.equal(description.tool, "alpha_ping");
  assert.deepEqual(description.actual, { kind: "length", value: descriptionMarker.length, limit: 500 });
  const serialized = JSON.stringify(loaded) ;
  assert.ok(!serialized.includes("INSTRUCTIONS_SECRET"));
  assert.ok(!serialized.includes("DESCRIPTION_SECRET"));
});

test("issues: a rejected config never leaks secrets through structured fields", t => {
  const workspace = mkWorkspace(t);
  const secrets = {
    env: "ENV_VALUE_s3cr3t",
    command: "/opt/SECRET_CMD_bin/bridge",
    arg: "ARG_VALUE_s3cr3t",
    baseUrl: "http://203.0.113.9/SECRET_PATH",
    authEnv: "SECRET_AUTH_ENV_NAME",
    instructions: "INSTR_s3cr3t",
  };
  const file = writeConfig(t, workspace, "secrets.json", {
    version: 1,
    services: [
      stdioService({
        name: "leaky",
        transport: "http",
        base_url: secrets.baseUrl,
        auth_env: secrets.authEnv,
        instructions: secrets.instructions,
        args: [secrets.arg],
        env: { TOKEN: secrets.env },
        command: secrets.command,
      }),
    ],
  });
  const loaded = loadOnly(file);
  assert.deepEqual(loaded.slots, []);
  assert.equal(loaded.rejected.length, 1);
  const [issue] = loaded.rejected;
  assert.equal(issue.code, "service_base_url_invalid");
  assert.equal(issue.actual, null);
  const serialized = JSON.stringify(loaded);
  for (const [label, value] of Object.entries(secrets)) {
    assert.ok(!serialized.includes(value), `${label} value must not leak`);
  }
});

test("issues: stderr is exactly issues.map(message), and rejected/notes partition it in order", t => {
  const root = mkWorkspace(t);
  const team = path.join(root, "Team");
  const seat = path.join(team, "agents", "seat");
  fs.mkdirSync(seat, { recursive: true });
  const userConfigPath = writeConfig(t, root, "user.json", {
    version: 1,
    services: [
      stdioService({ name: "gated", mount: { mode: "always", cwd_prefixes: ["/definitely/elsewhere"] } }),
      stdioService({ name: "bad name" }),
      stdioService({ tools: [toolDecl("alpha", "x", { description: "z".repeat(600) })] }),
    ],
  });
  writeLayer(path.join(team, ".rind"), []);
  fs.writeFileSync(path.join(team, ".rind", "external-tools.json"), "{ not json");
  const loaded = loadExternalToolConfigSlots({ userConfigPath, workspaceRoot: seat, builtinToolNames: BUILTIN_TOOL_NAMES });
  assert.ok(loaded.warnings.length >= 3, JSON.stringify(loaded.warnings));
  assert.deepEqual(loaded.warnings, loaded.issues.map(issue => issue.message));
  assert.deepEqual(loaded.rejected, loaded.issues.filter(issue => issue.kind === "rejected"));
  assert.deepEqual(loaded.notes, loaded.issues.filter(issue => issue.kind === "note"));
  assert.equal(loaded.rejected.length + loaded.notes.length, loaded.issues.length);
  assert.deepEqual(
    loaded.issues.map(issue => `${issue.kind}:${issue.code}`),
    ["rejected:service_name_invalid", "rejected:tool_description_too_long", "rejected:service_no_valid_tools", "note:service_not_mounted", "rejected:file_unparseable"],
  );
  for (const issue of loaded.issues) {
    assert.equal(typeof issue.code, "string");
    assert.equal(typeof issue.expected, "string");
    assert.equal(typeof issue.source, "string");
    assert.ok(issue.service === null || typeof issue.service === "string");
    assert.ok(issue.tool === null || typeof issue.tool === "string");
  }
});

test("issues: sources lists every consulted file in read order; global dedup names the file it came from", t => {
  const root = mkWorkspace(t);
  const team = path.join(root, "Team");
  const seat = path.join(team, "agents", "seat");
  fs.mkdirSync(seat, { recursive: true });
  // "alpha_beta_ping" is a legal name for both service "alpha" and service "alpha_beta".
  const userConfigPath = writeConfig(t, root, "user.json", {
    version: 1,
    services: [stdioService({ name: "alpha", tools: [toolDecl("alpha", "beta_ping")] })],
  });
  const teamConfig = writeLayer(path.join(team, ".rind"), [stdioService({ name: "alpha_beta", tools: [toolDecl("alpha_beta", "ping")] })]);
  const loaded = loadExternalToolConfigSlots({ userConfigPath, workspaceRoot: seat, builtinToolNames: BUILTIN_TOOL_NAMES });
  assert.deepEqual(loaded.slots.map(slot => slot.serviceName), ["alpha"]);
  assert.deepEqual(loaded.sources, [userConfigPath, teamConfig], "user config first, then ancestors outer -> inner");
  const deduped = loaded.rejected.find(issue => issue.code === "tool_name_duplicate_global");
  assert.ok(deduped, JSON.stringify(loaded.rejected));
  assert.equal(deduped.source, teamConfig, "the global pass knows which file declared the losing tool");
  assert.equal(deduped.service, "alpha_beta");
  assert.equal(deduped.tool, "alpha_beta_ping");
  assert.equal(loaded.rejected.at(-1).code, "service_no_unique_tools");
  assert.equal(loaded.rejected.at(-1).source, teamConfig);
});

test("issues: stderr keeps printing an invalid service name; the structured field does not carry it", t => {
  const workspace = mkWorkspace(t);
  const file = writeConfig(t, workspace, "badname.json", { version: 1, services: [stdioService({ name: "Bad Name" })] });
  const [issue] = loadOnly(file).rejected;
  assert.equal(issue.code, "service_name_invalid");
  assert.equal(issue.service, null);
  assert.equal(issue.message, '[external-tools] skipped service "Bad Name": name must match ^[a-z][a-z0-9_-]{0,15}$');
});

// ===== `rind external-tools check`: the runtime-side check =====

const sessionRule = () => ({ builtinToolNames: BUILTIN_TOOL_NAMES, reservedToolNames: reservedExternalToolNames(null) });

test("check: a directory reports what a session there loads, issue for issue", t => {
  const root = mkWorkspace(t);
  const team = path.join(root, "Team");
  const seat = path.join(team, "agents", "seat");
  fs.mkdirSync(seat, { recursive: true });
  const userConfigPath = writeConfig(t, root, "user.json", {
    version: 1,
    services: [stdioService({ name: "user", tools: [toolDecl("user", "ping")] })],
  });
  const teamConfig = writeLayer(path.join(team, ".rind"), [
    stdioService({ tools: [{ ...toolDecl("alpha", "ping"), description: "y".repeat(600) }] }),
    stdioService({ name: "gated", mount: { mode: "always", cwd_prefixes: ["/definitely/elsewhere"] } }),
  ]);
  const result = checkExternalToolConfig({ workspaceRoot: seat, userConfigPath });
  const session = loadExternalToolConfigSlots({ userConfigPath, workspaceRoot: seat, ...sessionRule() });
  assert.equal(result.ok, false, "something is rejected");
  assert.equal(result.failed, false, "nothing was unreadable");
  assert.deepEqual(result.issues, session.issues, "the same list, in the same order, as the session's loader");
  assert.deepEqual(result.rejected, session.rejected);
  assert.deepEqual(result.notes, session.notes);
  assert.deepEqual(result.mounted, session.slots.map(slot => slot.serviceName), ["user"]);
  assert.deepEqual(result.sources, session.sources, [userConfigPath, teamConfig]);
  assert.deepEqual(result.failures, []);
  assert.equal(result.workspaceRoot, seat);
  assert.equal(result.userConfigPath, userConfigPath);
  assert.equal(result.files, null);
  assert.deepEqual([result.rejected[0].code, result.rejected[0].actual], ["tool_description_too_long", { kind: "length", value: 600, limit: 500 }]);
  assert.deepEqual([result.notes[0].code, result.notes[0].service], ["service_not_mounted", "gated"]);

  // healthy: ok, and the gate matching the workspace mounts instead of noting
  writeLayer(path.join(team, ".rind"), [stdioService({ name: "gated", mount: { mode: "always", cwd_prefixes: [team] } })]);
  const healthy = checkExternalToolConfig({ workspaceRoot: seat, userConfigPath: null });
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.mounted, ["gated"]);
  assert.deepEqual([healthy.rejected, healthy.notes, healthy.sources], [[], [], [teamConfig]]);
});

test("check: the user config path defaults to the session's own default", t => {
  const root = mkWorkspace(t);
  assert.equal(defaultExternalToolConfigPath(path.join(root, "home")), path.join(root, "home", "external-tools.json"));
  const broken = writeConfig(t, root, "home/external-tools.json", { version: 2, services: [] });
  const result = checkExternalToolConfig({ workspaceRoot: root, userConfigPath: defaultExternalToolConfigPath(path.join(root, "home")) });
  assert.deepEqual(result.sources, [broken]);
  assert.equal(result.rejected[0].code, "file_version");
});

test("check: --file mode reads exactly the named files, with no workspace and no user config", t => {
  const root = mkWorkspace(t);
  const good = writeConfig(t, root, "good.json", {
    version: 1,
    services: [stdioService({ name: "gated", mount: { mode: "always", cwd_prefixes: [root] } })],
  });
  const bad = writeConfig(t, root, "bad.json", { version: 5, services: [] });
  const missing = path.join(root, "missing.json");
  const result = checkExternalToolConfig({ files: [good, bad, missing], workspaceRoot: root, userConfigPath: good });
  assert.deepEqual(result.sources, [good, bad], "the named files, in order");
  assert.deepEqual(result.rejected.map(issue => issue.source), [bad]);
  assert.deepEqual([result.rejected[0].code, result.rejected[0].actual], ["file_version", { kind: "version", value: 5 }]);
  // The gate would match `root` in directory mode; with no workspace it is a note.
  assert.deepEqual([result.notes[0].code, result.notes[0].service], ["service_not_mounted", "gated"]);
  assert.deepEqual(result.mounted, []);
  assert.deepEqual(result.failures, [{ path: missing, error: "ENOENT" }]);
  assert.equal(result.ok, false);
  assert.equal(result.failed, true);
  assert.equal(result.workspaceRoot, null, "the workspace and the user config are ignored in --file mode");
  assert.equal(result.userConfigPath, null);
  assert.deepEqual(result.files, [good, bad, missing]);

  // relative paths are reported as given, like the loader does
  const cwd = process.cwd();
  try {
    process.chdir(root);
    const relative = checkExternalToolConfig({ files: ["good.json"] });
    assert.equal(relative.ok, true);
    assert.deepEqual(relative.sources, ["good.json"]);
  } finally {
    process.chdir(cwd);
  }
});

test("check: reserved main-slot names are enforced only when the caller names them; builtin names always", t => {
  const root = mkWorkspace(t);
  // "agent_management" is a legal tool name for service "agent".
  const bridge = writeConfig(t, root, "bridge.json", {
    version: 1,
    services: [
      stdioService({ name: "agent", tools: [{ name: "agent_management", description: "bridge", parameters: { type: "object", properties: {} } }] }),
    ],
  });
  const plain = checkExternalToolConfig({ files: [bridge] });
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.mounted, ["agent"]);
  const withBridge = checkExternalToolConfig({ files: [bridge], mainSlotTools: ["agent_management"] });
  assert.equal(withBridge.ok, false);
  assert.deepEqual([withBridge.rejected[0].code, withBridge.rejected[0].tool], ["tool_name_reserved_collision", "agent_management"]);
  assert.deepEqual(reservedExternalToolNames(["agent_management"]), new Set([...BUILTIN_TOOL_NAMES, "agent_management"]));

  const builtin = writeConfig(t, root, "builtin.json", {
    version: 1,
    services: [stdioService({ name: "alpha", tools: [{ name: "bash", description: "x", parameters: { type: "object", properties: {} } }] })],
  });
  assert.equal(checkExternalToolConfig({ files: [builtin] }).rejected[0].code, "tool_name_builtin_collision");
});

test("check: a file that cannot be read is a failure to check; one that is read but refused is a rejection", t => {
  const root = mkWorkspace(t);
  const directory = path.join(root, "directory.json");
  fs.mkdirSync(directory);
  const locked = writeConfig(t, root, "locked.json", { version: 1, services: [stdioService()] });
  fs.chmodSync(locked, 0o000);
  let result;
  try {
    result = checkExternalToolConfig({ files: [directory, locked, path.join(root, "nowhere.json")] });
  } finally {
    fs.chmodSync(locked, 0o600);
  }
  assert.equal(result.ok, false);
  assert.equal(result.failed, true);
  assert.deepEqual(result.failures, [
    { path: directory, error: "not a regular file" },
    { path: locked, error: "EACCES" },
    { path: path.join(root, "nowhere.json"), error: "ENOENT" },
  ]);
  assert.deepEqual([result.issues, result.rejected, result.notes, result.sources, result.mounted], [[], [], [], [], []]);

  // Readable, so a verdict: a world-writable file is a rejected config, not a failure to check
  const open = writeConfig(t, root, "open.json", { version: 1, services: [stdioService()] });
  fs.chmodSync(open, 0o666);
  const refused = checkExternalToolConfig({ files: [open] });
  assert.equal(refused.failed, false);
  assert.deepEqual([refused.rejected[0].code, refused.sources], ["file_world_writable", [open]]);
});
