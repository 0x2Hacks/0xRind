import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ExternalTool } from "../dist/index.js";

// The stdio transport writes one JSON request to a short-lived bridge and
// reads one JSON reply back. These tests pin the request body (bridges such as
// SregDesk record seats by its session id field), and they cover the case that
// ends the shared Worker if the transport lets it: a bridge that closes stdin
// before a large request is written makes that write fail with EPIPE on
// proc.stdin. Every EPIPE case runs a real RuntimeWorker in a process of its
// own, with the project-level config the real runtime loads, through the
// executor the turn loop uses; "the Worker survives" is the exit code of that
// process.

const here = path.dirname(fileURLToPath(import.meta.url));
const workerModule = path.join(here, "..", "dist", "server", "worker.js");
// Larger than any pipe buffer (64 KiB by default on Linux): the write can never
// finish before the bridge closes its end, so the EPIPE is certain, not a race.
const BIG = 1 << 20;

function mkScratch(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rind-ext-stdio-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

const write = (dir, name, source) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
};

// A bridge that never reads its request. How it ends comes from argv[2].
const QUIT_BRIDGE = `
const mode = process.argv[2];
const finish = () => {
  if (mode === "close-stderr") process.stderr.write("sreg: registry is locked, another verify is running\\n");
  if (mode === "now-stderr") process.stderr.write("bridge: config file is missing\\n");
  if (mode === "close-exit0") process.stdout.write(JSON.stringify({ ok: true, result: { ignored_input: true } }));
  process.exit(mode === "close-exit0" ? 0 : 3);
};
if (mode.startsWith("close")) {
  // The read end of stdin goes first and the process follows 300 ms later, so
  // the Worker sees the failed write before it sees the exit.
  require("node:fs").closeSync(0);
  setTimeout(finish, 300);
} else {
  finish();
}
`;

// Reads the whole request, answers once on stdout, and says what it saw.
const ECHO_BRIDGE = `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => (raw += chunk)).on("end", () => {
  process.stderr.write("echo: handling one request\\n");
  const req = JSON.parse(raw);
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      pong: req.params.msg ?? null,
      method: req.method,
      keys: Object.keys(req).sort(),
      runtimeSessionId: req.runtimeSessionId ?? null,
      snake: req.runtime_session_id ?? null,
      bytes: Buffer.byteLength(raw, "utf8"),
    },
  }));
});
`;

// Reads the whole request and exits 2: how the request was consumed is the
// only thing that changes from one mode to the next.
const READ_THEN_FAIL_BRIDGE = `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => (raw += chunk)).on("end", () => {
  const mode = process.argv[2];
  if (raw.length === 0) process.exit(9);
  if (mode === "stderr") process.stderr.write("sreg: registry file is corrupt\\n");
  if (mode === "long") process.stderr.write("x".repeat(5000) + "END");
  process.exit(2);
});
`;

// The SregDesk bridge as its onboarding note describes it: a short process
// that reads one request, logs the seat it saw on stderr, answers once.
const SREG_BRIDGE = `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => (raw += chunk)).on("end", () => {
  const req = JSON.parse(raw);
  process.stderr.write("[rind_external_tool] " + req.method + " seat=" + req.runtimeSessionId + "\\n");
  if (req.method === "sreg_show") {
    process.stdout.write(JSON.stringify({ ok: true, result: { summary: "S-001 is registered at v3", data: { id: req.params.id }, seat: req.runtimeSessionId } }));
  } else if (req.method === "sreg_list") {
    process.stdout.write(JSON.stringify({ ok: true, result: { summary: "2 objects", data: { ids: ["S-001", "S-002"] }, seat: req.runtimeSessionId } }));
  } else {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: "ENOTFOUND", message: "unknown method" } }));
  }
});
`;

// `bridge` and `mode` name the script and behaviour the Worker host picks.
const stdioService = (name, bridge, mode, tools) => ({
  name,
  transport: "stdio",
  bridge,
  mode: mode ?? null,
  tools,
});
const stringTool = (name, field) => ({
  name,
  description: `${name} for the test`,
  parameters: { type: "object", properties: { [field]: { type: "string" } }, required: [field] },
});

// The real Worker in a process of its own: it loads the project config the way
// production does, and every call goes through the executor the turn loop uses.
const HOST = `
import fs from "node:fs";
import path from "node:path";
const [workerModule, workspace, callsFile] = process.argv.slice(2);
const { RuntimeWorker } = await import(workerModule);
const worker = new RuntimeWorker({ workspaceRoot: workspace, sessionDir: path.join(workspace, "sessions") });
let out;
try {
  const info = await worker.createConversation({ workspace_root: workspace });
  const sessionId = String(info.session_id || "");
  const container = await worker.execution.start(sessionId);
  const results = [];
  for (const call of JSON.parse(fs.readFileSync(callsFile, "utf8"))) {
    const args = { ...(call.args || {}) };
    if (call.pad) args[call.pad] = "x".repeat(call.padSize);
    const r = await container.tool_executor.executeAsync(call.name, args);
    results.push({
      name: call.name,
      status: r.status,
      error_msg: r.error_msg ?? null,
      error_type: r.error_type ?? null,
      failure_status: r.failure_status ?? null,
      result: r.result_str ? JSON.parse(r.result_str) : null,
    });
  }
  out = { sessionId, catalog: container.tool_registry.schemas.map(s => s.function.name), results };
} finally {
  await worker.close().catch(() => {});
}
process.stdout.write(JSON.stringify(out) + "\\n", () => process.exit(0));
`;

function runWorkerHost(t, { services, configRoot = null, workspace = null, calls }) {
  const scratch = mkScratch(t);
  const bridges = {
    quit: write(scratch, "quit.cjs", QUIT_BRIDGE),
    echo: write(scratch, "echo.cjs", ECHO_BRIDGE),
    sreg: write(scratch, "rind_external_tool.cjs", SREG_BRIDGE),
  };
  const named = services.map(service => {
    const copy = { ...service, command: process.execPath };
    if (service.bridge) copy.args = [bridges[service.bridge], ...(service.mode ? [service.mode] : [])];
    return copy;
  });
  // The config goes where the real runtime looks for it: the workspace itself,
  // or a <Team> directory that seats under it inherit.
  const root = workspace || scratch;
  write(configRoot || root, ".rind/external-tools.json", JSON.stringify({ version: 1, services: named }, null, 2));
  const host = write(scratch, "host.mjs", HOST);
  const callsFile = write(scratch, "calls.json", JSON.stringify(calls));
  const run = spawnSync(process.execPath, [host, workerModule, root, callsFile], {
    encoding: "utf8",
    timeout: 120_000,
    killSignal: "SIGKILL",
    // The Worker's own home, so nothing here reads or writes the real ~/.rind.
    env: { ...process.env, RIND_HOME: path.join(scratch, "rind-home") },
  });
  const tail = (run.stderr || "").split("\n").slice(-12).join("\n");
  assert.equal(
    run.signal,
    null,
    `the Worker process was killed instead of finishing\n${tail}`,
  );
  assert.equal(run.status, 0, `the Worker process must survive every call\n${tail}`);
  assert.doesNotMatch(run.stderr || "", /write EPIPE|uncaught|Unhandled/, "no uncaught error in the Worker");
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

const bigCall = (name, field) => ({ name, args: { [field]: "x" }, pad: field, padSize: BIG });

test("stdio: a bridge that closes stdin and exits 3 before reading a large request fails that call with its own stderr; the Worker goes on", async t => {
  const out = await runWorkerHost(t, {
    services: [stdioService("quit", "quit", "close-stderr", [stringTool("quit_ping", "msg")]), stdioService("echo", "echo", null, [stringTool("echo_ping", "msg")])],
    calls: [bigCall("quit_ping", "msg"), { name: "echo_ping", args: { msg: "still here" } }, bigCall("quit_ping", "msg")],
  });
  const [failed, next, again] = out.results;
  assert.equal(failed.status, "error");
  assert.equal(failed.failure_status, "failed");
  // The message is stderr as written, newline included: nothing of the failed
  // write is in it.
  assert.equal(failed.error_msg, "sreg: registry is locked, another verify is running\n");
  assert.equal(failed.result, null);
  assert.equal(next.status, "ok");
  assert.equal(next.result.data.pong, "still here", "the call right after the failure succeeds");
  assert.equal(again.status, "error", "and the failing bridge can be called again");
  assert.equal(again.error_msg, "sreg: registry is locked, another verify is running\n");
});

test("stdio: a bridge that exits 3 before reading a large request without a word: the failure names the lost write", async t => {
  const out = await runWorkerHost(t, {
    services: [stdioService("quit", "quit", "close-silent", [stringTool("quit_ping", "msg")]), stdioService("echo", "echo", null, [stringTool("echo_ping", "msg")])],
    calls: [bigCall("quit_ping", "msg"), { name: "echo_ping", args: { msg: "after" } }],
  });
  const [failed, next] = out.results;
  assert.equal(failed.status, "error");
  // The EPIPE was real (it is the message Node gives it) and it reached the
  // model as this call's failure instead of ending the Worker.
  assert.equal(failed.error_msg, "write EPIPE");
  assert.equal(failed.error_type, "Error");
  assert.equal(next.status, "ok");
  assert.equal(next.result.data.pong, "after");
});

test("stdio: a bridge that exits at once, the way a crashing tool does: the Worker survives and stderr is kept", async t => {
  const out = await runWorkerHost(t, {
    services: [
      stdioService("loud", "quit", "now-stderr", [stringTool("loud_ping", "msg")]),
      stdioService("mute", "quit", "now-silent", [stringTool("mute_ping", "msg")]),
      stdioService("echo", "echo", null, [stringTool("echo_ping", "msg")]),
    ],
    calls: [bigCall("loud_ping", "msg"), bigCall("mute_ping", "msg"), { name: "echo_ping", args: { msg: "last" } }],
  });
  const [loud, mute, last] = out.results;
  assert.equal(loud.status, "error");
  assert.equal(loud.error_msg, "bridge: config file is missing\n");
  assert.equal(mute.status, "error");
  // Exit and failed write arrive together here; which one the Worker sees
  // first decides whether the write can be named.
  assert.ok(["write EPIPE", "External tool failed."].includes(mute.error_msg), `unexpected message: ${mute.error_msg}`);
  assert.equal(last.status, "ok");
  assert.equal(last.result.data.pong, "last");
});

test("stdio: a bridge that never reads its input but exits 0 with a reply still succeeds", async t => {
  const out = await runWorkerHost(t, {
    services: [stdioService("quit", "quit", "close-exit0", [stringTool("quit_ping", "msg")])],
    calls: [bigCall("quit_ping", "msg")],
  });
  const [reply] = out.results;
  assert.equal(reply.status, "ok", "a failed write must not fail a tool that answered");
  assert.deepEqual(reply.result.data, { ignored_input: true });
});

test("stdio: a bridge that reads the whole request and exits non-zero: stderr's last 2000 chars, or External tool failed. (unchanged)", async t => {
  const scratch = mkScratch(t);
  const bridge = write(scratch, "read-then-fail.cjs", READ_THEN_FAIL_BRIDGE);
  const run = async mode => {
    const tool = new ExternalTool({
      transport: "stdio",
      serviceName: "late",
      command: process.execPath,
      args: [bridge, mode],
      env: {},
      timeoutMs: 5000,
      tools: [stringTool("late_ping", "msg")],
    });
    return await tool.call("sess-late", "late_ping", { msg: "read me" }, null, null);
  };
  await assert.rejects(run("stderr"), { message: "sreg: registry file is corrupt\n" });
  await assert.rejects(run("silent"), { message: "External tool failed." });
  await assert.rejects(run("long"), error => {
    assert.equal(error.message.length, 2000, "only the tail of stderr is kept");
    assert.ok(error.message.endsWith("END"), "and it is the tail, not the head");
    return true;
  });
});

test("the request body: stdio carries method, params and runtimeSessionId; HTTP carries params and runtime_session_id", async t => {
  // stdio, through the real Worker: the field carries the calling session's id.
  const out = await runWorkerHost(t, {
    services: [stdioService("echo", "echo", null, [stringTool("echo_ping", "msg")])],
    calls: [{ name: "echo_ping", args: { msg: "who is calling" } }],
  });
  const seen = out.results[0].result.data;
  assert.equal(out.results[0].status, "ok");
  assert.deepEqual(seen.keys, ["method", "params", "runtimeSessionId"], "the stdio request body, by name");
  assert.equal(seen.method, "echo_ping");
  assert.equal(seen.runtimeSessionId, out.sessionId);
  assert.equal(seen.snake, null, "the stdio body does not also carry the HTTP name");
  assert.ok(seen.bytes < 4096, "an ordinary request fits the pipe buffer; no failed write is possible for it");

  // HTTP, against a loopback server that keeps what it was posted.
  const posted = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => (body += chunk)).on("end", () => {
      const parsed = JSON.parse(body);
      posted.push({ url: request.url, keys: Object.keys(parsed).sort(), body: parsed });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result: { q: parsed.params.q } }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const tool = new ExternalTool({
    transport: "http",
    serviceName: "beta",
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    command: "",
    args: [],
    env: {},
    tools: [{ name: "beta_query", description: "d", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
  });
  const reply = await tool.call("sess-http-1", "beta_query", { q: "seat?" }, null, null);
  assert.deepEqual(reply, { ok: true, result: { q: "seat?" } });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, "/tool/beta_query", "the HTTP request carries the method in its path");
  assert.deepEqual(posted[0].keys, ["params", "runtime_session_id"], "the HTTP request body, by name");
  assert.equal(posted[0].body.runtime_session_id, "sess-http-1");
  assert.equal("runtimeSessionId" in posted[0].body, false, "the HTTP body does not also carry the stdio name");
});

test("the SregDesk shape (project mount, 20 s timeout, 16 KB cap, <Team>/.rind inherited by a seat) round-trips unchanged", async t => {
  const scratch = mkScratch(t);
  const team = path.join(scratch, "SregDesk");
  const seat = path.join(team, "agents", "schema");
  fs.mkdirSync(seat, { recursive: true });
  const out = await runWorkerHost(t, {
    configRoot: team,
    workspace: seat,
    services: [
      {
        name: "sreg",
        transport: "stdio",
        bridge: "sreg",
        timeout_ms: 20000,
        max_response_bytes: 16384,
        mount: { mode: "project", cwd_prefixes: [team] },
        instructions: "Use sreg_* tools for read-only strategy registry lookups.",
        tools: [
          { name: "sreg_list", description: "List registered strategy/asset objects.", parameters: { type: "object", properties: { status: { type: "string" }, query: { type: "string" }, limit: { type: "integer" } } } },
          { name: "sreg_show", description: "Show one registered object.", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        ],
      },
    ],
    calls: [
      { name: "sreg_show", args: { id: "S-001" } },
      { name: "sreg_list", args: { limit: 5 } },
    ],
  });
  assert.ok(out.catalog.includes("sreg_list") && out.catalog.includes("sreg_show"), "inherited from <Team>/.rind into the seat's catalog");
  assert.ok(out.catalog.includes("bash"), "the builtin catalog is intact beside it");
  const [shown, listed] = out.results;
  assert.equal(shown.status, "ok");
  assert.deepEqual(shown.result.data, { summary: "S-001 is registered at v3", data: { id: "S-001" }, seat: out.sessionId });
  assert.equal(listed.status, "ok");
  assert.equal(listed.result.data.seat, out.sessionId, "the bridge records the seat by the session id it was sent");
});
