import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectSharedRuntime, sharedRuntimePaths, stopSharedRuntime } from "../dist/client/shared-runtime.js";
import { until } from "./helpers/background-runtime.mjs";

// The host talks to its Worker over stdin, and a Worker can go away while a
// message is still being written to it: it closes stdin and exits, it is
// killed, or it asks the host something and is gone before the answer is
// written. The write then fails with EPIPE, which Node emits as an "error" on
// child.stdin. request() hears the same failure through its write callback and
// handleExit() through "close", so that "error" has nobody to report to:
// unhandled, it is an uncaught exception that ends the host, and with it every
// conversation a shared host serves. Each case below runs the real host code in
// a process of its own, with no uncaughtException handler, against a Worker
// that does one of those things on request; "the host survives" is its exit
// code. The same Worker then goes through the real shared host.

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeClientModule = path.join(here, "..", "dist", "client", "runtime-client.js");
const sharedServerEntry = path.join(here, "..", "dist", "client", "shared-server.js");
// Larger than the socket buffer a stdio pipe gets on Linux (about 208 KiB), so
// the write can never finish before the Worker closes its end: the EPIPE is
// certain, not a race.
const BIG = 1 << 20;
const NOT_RUNNING = "Runtime is not running. Start it before sending a request.";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A Worker that answers the protocol and, when asked, goes away the way a dying
// Worker does. `test/arm` says how in `mode`: "close" closes its end of stdin
// and exits 3 with a line on stderr `waitMs` later; "reverse" closes its end
// of stdin and only then asks the host something (the host's answer is `size`
// long), so the answer is written to a closed pipe for certain, and exits the
// same way; "wait-kill" keeps stdin open and never reads it again, until
// something kills it. Every other request is answered normally.
const QUIT_WORKER = `
const fs = require("node:fs");
const reply = (r, result) =>
  process.stdout.write(JSON.stringify({ kind: "response", request_id: r.request_id, result }) + "\\n");
let reading = true;
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  if (!reading) return;
  buffered += chunk;
  for (let at = buffered.indexOf("\\n"); at >= 0; at = buffered.indexOf("\\n")) {
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    const params = request.params || {};
    if (request.method === "initialize") {
      reply(request, { protocol_version: "2", version: "quit-worker", capabilities: [], methods: [] });
    } else if (request.method === "shutdown") {
      reply(request, { ok: true });
      process.exit(0);
    } else if (request.method === "test/ping") {
      reply(request, { pong: String(params.msg ?? ""), bytes: String(params.pad ?? "").length });
    } else if (request.method === "rind/tasks/running") {
      reply(request, { tasks: [] });
    } else if (request.method === "test/arm") {
      reply(request, { armed: params.mode });
      if (params.mode === "close" || params.mode === "reverse") {
        // The read end of stdin goes first and the process follows waitMs
        // later, so the host sees the failed write before it sees the exit.
        // The close waits one turn: a descriptor closed while the read that
        // got here is still being finished ends the process by abort, not by
        // the exit below.
        reading = false;
        setImmediate(() => {
          process.stdin.pause();
          fs.closeSync(0);
          if (params.mode === "reverse") {
            process.stdout.write(JSON.stringify({
              kind: "request",
              request_id: "worker-1",
              method: "test/reverse",
              params: { size: Number(params.size ?? 0) },
            }) + "\\n");
          }
        });
        setTimeout(() => {
          process.stderr.write("quit-worker: closed stdin on purpose\\n");
          process.exit(3);
        }, Number(params.waitMs ?? 300));
      } else if (params.mode === "wait-kill") {
        // Keeps stdin open and never reads it again. The timer only keeps the
        // process up: with nothing left to wait for it would exit by itself.
        reading = false;
        setImmediate(() => process.stdin.pause());
        setInterval(() => {}, 1000);
      }
    } else {
      reply(request, { ok: true });
    }
  }
});
`;

// The real host in a process of its own, with no uncaughtException handler: it
// runs a plan against a Worker and prints what each step returned and what it
// saw of the Worker's exits. Nothing here listens on child.stdin: an "error"
// with no listener is what the plan is meant to cause.
const HOST = `
import fs from "node:fs";
const { createRuntimeClient } = await import(process.argv[2]);
const [workerPath, planFile] = process.argv.slice(3);
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const events = [];
const exits = [];
// How many of the exits so far a waitExit step has returned already.
let reported = 0;
const client = createRuntimeClient({
  runtimePath: workerPath,
  rindHome: process.env.RIND_HOME,
  cwd: process.env.RIND_HOME,
  onRequest: message => ({ value: "y".repeat(Number(message.params?.size ?? 0)) }),
  onExit: (code, signal, info) => {
    const seen = { code, signal, message: info.error.message };
    events.push(seen);
    for (const wake of exits.splice(0)) wake(seen);
  },
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rejected = promise =>
  promise.then(value => ({ failed: "resolved", value }), error => ({ message: error.message }));
const steps = {
  start: () => ({ pid: client.start().pid }),
  request: async ({ method, params }) => ({ value: await client.request(method, params) }),
  roundTrips: async ({ count, method, params }) => {
    const values = [];
    for (let i = 0; i < count; i++) values.push(await client.request(method, params));
    return { values };
  },
  reject: ({ method, params }) => rejected(client.request(method, params)),
  requestThenKill: async ({ method, params, waitMs }) => {
    const pending = rejected(client.request(method, params));
    await sleep(waitMs);
    client.child.kill("SIGKILL");
    return await pending;
  },
  // Returns the next exit of the Worker, whether it is still to come or it
  // happened before this step.
  waitExit: async () => {
    if (events.length > reported) return events[reported++];
    const seen = await new Promise(resolve => exits.push(resolve));
    reported += 1;
    return seen;
  },
  shutdown: async () => {
    await client.shutdown();
    return {};
  },
  sleep: async ({ ms }) => {
    await sleep(ms);
    return {};
  },
};
const out = [];
for (const step of plan) {
  try {
    out.push({ name: step.name, ok: true, ...await steps[step.op](step) });
  } catch (error) {
    out.push({ name: step.name, ok: false, error: error.message });
  }
}
process.stdout.write(JSON.stringify({ steps: out, events }) + "\\n", () => process.exit(0));
`;

function mkScratch(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rind-host-stdin-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

const write = (dir, name, source) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
};

// Runs `plan` in the host process and returns what it printed. The host must
// finish by itself with exit code 0: an unhandled "error" on child.stdin ends
// it with 1 and "Unhandled 'error' event" on stderr. Its stderr must hold
// nothing else either: a request that left an error listener behind on stdin
// would show up as Node's memory-leak warning once there were more than ten.
function runHostPlan(t, plan) {
  const scratch = mkScratch(t);
  const worker = write(scratch, "quit-worker.cjs", QUIT_WORKER);
  const host = write(scratch, "host.mjs", HOST);
  const planFile = write(scratch, "plan.json", JSON.stringify(plan));
  // The host's own home, so nothing here touches the real ~/.rind.
  const rindHome = path.join(scratch, "rind-home");
  fs.mkdirSync(rindHome, { recursive: true });
  const run = spawnSync(process.execPath, [host, runtimeClientModule, worker, planFile], {
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
    env: { ...process.env, RIND_HOME: rindHome },
  });
  const tail = (run.stderr || "").split("\n").slice(-12).join("\n");
  assert.equal(run.signal, null, `the host process was killed instead of finishing\n${tail}`);
  assert.equal(run.status, 0, `the host process must survive its Worker going away\n${tail}`);
  assert.doesNotMatch(run.stderr || "", /unhandled|uncaught|memory leak/i, "no uncaught error and no listener left behind in the host");
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

const step = (out, name) => {
  const found = out.steps.find(item => item.name === name);
  assert.ok(found, `the host ran step "${name}"`);
  assert.equal(found.ok, true, `step "${name}" threw: ${found.error}`);
  return found;
};

const plan = (...steps) => steps.map(([name, op, options]) => ({ name, op, ...options }));
// A request too large for the socket buffer: its write is still pending when
// the Worker goes away.
const BIG_PING = { method: "test/ping", params: { pad: "x".repeat(BIG) } };

// What every case ends with: the Worker is started again and a request goes
// through, then the host shuts it down in order.
const GOES_ON = [
  ["restart", "start"],
  ["still here", "request", { method: "test/ping", params: { msg: "still here" } }],
  ["shutdown", "shutdown"],
];

function assertGoesOn(out, firstPid) {
  assert.notEqual(step(out, "restart").pid, firstPid, "a new Worker is started");
  assert.deepEqual(step(out, "still here").value, { pong: "still here", bytes: 0 });
  step(out, "shutdown");
}

test("a Worker that closes stdin and exits 3 before a large request is written: the request fails with EPIPE, the host goes on", async t => {
  const out = await runHostPlan(t, plan(
    ["start", "start"],
    // Twelve round trips first: past the ten listeners Node warns about, so a
    // request that left an error listener behind on stdin would be said.
    ["round trips", "roundTrips", { count: 12, method: "test/ping", params: { msg: "hello" } }],
    ["arm", "request", { method: "test/arm", params: { mode: "close" } }],
    ["lost", "reject", BIG_PING],
    ["after", "reject", { method: "test/ping", params: { msg: "too late" } }],
    ["exit", "waitExit"],
    ...GOES_ON,
  ));
  assert.deepEqual(step(out, "round trips").values, Array.from({ length: 12 }, () => ({ pong: "hello", bytes: 0 })));
  assert.deepEqual(step(out, "arm").value, { armed: "close" });
  // The write callback reports the lost write to its own request.
  assert.equal(step(out, "lost").message, "write EPIPE");
  // The failed write took stdin down while the Worker was still up.
  assert.equal(step(out, "after").message, NOT_RUNNING);
  // Two exits: the Worker that went away, then the one started after it,
  // shut down in order.
  assert.deepEqual(out.events, [
    { code: 3, signal: null, message: "Runtime exited with 3" },
    { code: 0, signal: null, message: "Runtime exited with 0" },
  ]);
  assertGoesOn(out, step(out, "start").pid);
});

test("a Worker that asks the host something and is gone before the answer is written: that write has no callback to report to, and the host goes on", async t => {
  const out = await runHostPlan(t, plan(
    ["start", "start"],
    ["arm", "request", { method: "test/arm", params: { mode: "reverse", size: BIG, waitMs: 1000 } }],
    ["settled", "sleep", { ms: 100 }],
    ["after", "reject", { method: "test/ping", params: { msg: "too late" } }],
    ["exit", "waitExit"],
    ...GOES_ON,
  ));
  assert.deepEqual(step(out, "arm").value, { armed: "reverse" });
  // The Worker lives for a second yet, so only the answer's failed write can
  // have taken stdin down: the next request is refused before it is written.
  assert.equal(step(out, "after").message, NOT_RUNNING);
  // Two exits: the Worker that went away, then the one started after it,
  // shut down in order.
  assert.deepEqual(out.events, [
    { code: 3, signal: null, message: "Runtime exited with 3" },
    { code: 0, signal: null, message: "Runtime exited with 0" },
  ]);
  assertGoesOn(out, step(out, "start").pid);
});

// A write that fails rejects its request through the write callback first; Node
// emits the same EPIPE as an "error" on child.stdin right after, when nothing
// waits for it any more. That is the error the handler in start() exists for,
// and it cannot be watched for here without handling it, so what is asserted
// is what the host does: the request fails with the EPIPE, and the host goes on.
test("a Worker killed while a large request is still being written: the request fails with EPIPE, the host goes on", async t => {
  const out = await runHostPlan(t, plan(
    ["start", "start"],
    ["arm", "request", { method: "test/arm", params: { mode: "wait-kill" } }],
    ["lost", "requestThenKill", { ...BIG_PING, waitMs: 50 }],
    ["exit", "waitExit"],
    ...GOES_ON,
  ));
  assert.deepEqual(step(out, "arm").value, { armed: "wait-kill" });
  assert.equal(step(out, "lost").message, "write EPIPE");
  assert.deepEqual(out.events, [
    { code: null, signal: "SIGKILL", message: "Runtime exited with SIGKILL" },
    { code: 0, signal: null, message: "Runtime exited with 0" },
  ]);
  assertGoesOn(out, step(out, "start").pid);
});

// Hooks registered with t.after run in the order they were registered. Removing
// `home` is registered twice: first, so that it happens even when the test fails
// before the host is up, and again once everything that writes under `home`
// has registered its own hook.
const removeHome = (t, home) => t.after(() => fs.rmSync(home, { recursive: true, force: true }));

// The shared host the way connectSharedRuntime starts it (shared-runtime.ts),
// in a process of this test's own so that its exit code and its stderr can be
// read. A host whose Worker exits stops itself in order (shared-server.ts,
// onExit) and exits 0; an unhandled "error" on child.stdin ends it with 1.
function startSharedHost(t, home, worker) {
  const paths = sharedRuntimePaths(home);
  fs.mkdirSync(paths.directory, { recursive: true });
  const host = spawn(
    process.execPath,
    [
      sharedServerEntry,
      JSON.stringify({ rindHome: home, runtimePath: worker }),
      "--rind-host-nonce=" + randomUUID(),
    ],
    { cwd: paths.directory, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RIND_HOME: home } },
  );
  let stderr = "";
  host.stdout.resume();
  host.stderr.setEncoding("utf8");
  host.stderr.on("data", chunk => (stderr += chunk));
  const exited = new Promise(resolve => host.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(() => {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
  });
  return { pid: host.pid, paths, exited, stderr: () => stderr, log: () => fs.readFileSync(paths.log, "utf8") };
}

// A shared host in `home` that runs `worker`, and a connection to it. The
// connection starts nothing and replaces nothing.
async function sharedHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-shared-stdin-"));
  removeHome(t, home);
  const worker = write(home, "quit-worker.cjs", QUIT_WORKER);
  const first = startSharedHost(t, home, worker);
  const client = await until(async () => {
    try {
      return await connectSharedRuntime({ rindHome: home, start: false });
    } catch {
      return null;
    }
  }, "the shared host to listen");
  t.after(() => client.close());
  removeHome(t, home);
  return { home, worker, first, client };
}

// The host stopped the way it does when its Worker exits: in order, with the
// reason in its log, not on an unhandled error.
async function assertStoppedInOrder(first) {
  const { code, signal } = await first.exited;
  assert.equal(signal, null, "the shared host was killed");
  assert.equal(code, 0, `the shared host must not end on an unhandled error\n${first.stderr()}`);
  assert.doesNotMatch(first.stderr(), /unhandled|uncaught/i, "no uncaught error in the shared host");
  assert.match(await first.log(), /host stopped .*reason=worker_exit/);
}

// The next connection starts a fresh host through connectSharedRuntime
// itself, and a request goes through it.
async function assertFreshHost(t, home, worker) {
  const next = await connectSharedRuntime({ rindHome: home, runtimePath: worker });
  t.after(async () => {
    next.close();
    await stopSharedRuntime({ rindHome: home });
  });
  assert.equal((await next.request("test/ping", { msg: "still here" })).pong, "still here");
  await next.request("runtime/shutdown");
  next.close();
}

test("through the real shared host: a Worker that closes stdin fails that request, the host stays up until the Worker exits, and the next connection gets a fresh host", { timeout: 60000 }, async t => {
  const { home, worker, first, client } = await sharedHome(t);
  await client.request("test/arm", { mode: "close", waitMs: 1000 });
  await assert.rejects(client.request(BIG_PING.method, BIG_PING.params), /EPIPE/);

  // The Worker lives for a second yet: the host that failed the write is still
  // the one answering.
  const probe = await connectSharedRuntime({ rindHome: home, start: false });
  t.after(() => probe.close());
  assert.equal((await probe.request("runtime/info")).pid, first.pid, "the same host, still up");

  await assertStoppedInOrder(first);
  await assertFreshHost(t, home, worker);
});

test("through the real shared host: a Worker that asks the host something and is gone before the answer is written fails the next request, and the host stops in order", { timeout: 60000 }, async t => {
  const { home, worker, first, client } = await sharedHome(t);
  await client.request("test/arm", { mode: "reverse", waitMs: 1000 });
  await sleep(100);
  // The shared host answers what its Worker asks with an empty string, in a
  // write that has no callback of its own. Its failure took stdin down while
  // the Worker was still up, so the next request is refused before it is
  // written.
  await assert.rejects(client.request("test/ping", { msg: "too late" }), { message: NOT_RUNNING });

  await assertStoppedInOrder(first);
  await assertFreshHost(t, home, worker);
});

test("through the real shared host: a Worker killed while a large request is still being written fails that request, and the host stops in order", { timeout: 60000 }, async t => {
  const { home, worker, first, client } = await sharedHome(t);
  await client.request("test/arm", { mode: "wait-kill" });
  const pending = client.request(BIG_PING.method, BIG_PING.params);
  await sleep(50);
  const record = JSON.parse(fs.readFileSync(first.paths.record, "utf8"));
  assert.equal(record.pid, first.pid);
  process.kill(record.workerPid, "SIGKILL");
  await assert.rejects(pending, /EPIPE/);

  await assertStoppedInOrder(first);
  await assertFreshHost(t, home, worker);
});
