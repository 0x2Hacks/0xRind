// A turn says "running" on disk only while a Worker drives it. A Worker stopped outright (a kill
// -9, a crash; before this, a SIGTERM as well, which an upgrade sends to host and Worker alike)
// cannot unwind its turns, and "running" used to stay on disk for good with nobody left to finish
// it. Now a Worker that receives SIGTERM stops in order and cancels what it runs; a Worker that
// stops with a turn still unwinding leaves that turn "interrupted"; and the next Worker to open a
// session says the same about a turn it finds still "running". An interrupted turn stays
// resumable. Every case runs real components: stores on disk, a RuntimeWorker, and the shared
// host in processes of its own.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  JsonlSessionStore,
  RuntimeDispatcher,
  RuntimeWorker,
  TURN_INTERRUPTED_REASON,
} from "../dist/index.js";
import { connectSharedRuntime, sharedRuntimePaths } from "../dist/client/shared-runtime.js";
import { configureFixtureHome, startScriptedFixtureProvider } from "./helpers/fixture-provider.mjs";
import { until } from "./helpers/background-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sharedServerEntry = path.join(here, "..", "dist", "client", "shared-server.js");
const TERMINAL_EVENTS = new Set(["turn_completed", "turn_failed", "turn_cancelled"]);

// Before its first turn a session has no meta.json yet: nothing is known about its turn.
const turnStateIn = async (sessionsDir, sessionId) => {
  try {
    return JSON.parse(await readFile(path.join(sessionsDir, sessionId, "meta.json"), "utf8")).turn_state ?? null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

// A model that answers at once, or holds every request open for as long as `hold` is set: a turn
// that is in the middle of a model request for as long as a test needs.
async function startHoldableFixtureProvider() {
  const held = new Set();
  const model = { hold: false };
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-fast" }, { id: "fixture-pro" }] }));
      return;
    }
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.on("close", () => held.delete(res));
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: model.hold ? "Working" : "Nothing more to do." }, finish_reason: null }] })}\n\n`,
      );
      if (model.hold) {
        held.add(res);
        return;
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 } })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model,
    async close() {
      for (const res of held) res.destroy();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const removeLater = (t, dir) => t.after(() => rm(dir, { recursive: true, force: true }));
const turnStateOf = home => sessionId => turnStateIn(path.join(home, "sessions"), sessionId);

// A model, and a home with a workspace for Workers, all in this process: what the Worker process
// runs, short of the signals. `worker()` makes a Worker over the same files, so that one Worker
// can leave a session for the next. Everything made here is stopped when the test ends, in the
// order it depends on.
async function workerHome(t, decide) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-turn-stop-worker-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  const sessionsDir = path.join(tmp, "sessions");
  const previousHome = process.env.RIND_HOME;
  const workers = [];
  let fixture = null;
  t.after(async () => {
    await Promise.allSettled(workers.map(worker => worker.close()));
    await fixture?.close();
    if (previousHome === undefined) delete process.env.RIND_HOME;
    else process.env.RIND_HOME = previousHome;
    await rm(tmp, { recursive: true, force: true });
  });
  await mkdir(rindHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  fixture = await startScriptedFixtureProvider({ decide });
  await configureFixtureHome(rindHome, fixture.baseUrl);
  process.env.RIND_HOME = rindHome;
  return {
    workspace,
    sessionsDir,
    turnState: sessionId => turnStateIn(sessionsDir, sessionId),
    async worker() {
      const worker = new RuntimeWorker({ workspaceRoot: workspace, sessionDir: sessionsDir });
      workers.push(worker);
      await worker.initialize();
      return worker;
    },
  };
}

// A Worker's turn that is in the middle of a tool call for as long as the test needs: the call
// never comes back, so nothing the Worker would do after it ever happens. Resolves once the turn
// is running on disk.
async function startTurnStuckInCall(worker, sessionId) {
  const spec = (await worker.execution.start(sessionId)).tool_registry.specsByName.get("read_file");
  let announce;
  const entered = new Promise(resolve => { announce = resolve; });
  spec.handler = () => {
    announce();
    return new Promise(() => {});
  };
  const turn = (async () => {
    for await (const _event of worker.execution.runTurn(sessionId, { query: "Read notes.txt." })) {
      // nothing more is ever yielded
    }
  })();
  turn.catch(() => {});
  await entered;
}

function createMemoryClient(worker) {
  const sent = [];
  const dispatcher = new RuntimeDispatcher(worker, {
    writer: { async send(msg) { sent.push(msg); } },
  });
  let counter = 0;
  return {
    dispatcher,
    async rpc(method, params = {}) {
      counter += 1;
      const requestId = `req_${counter}`;
      await dispatcher.dispatch({ kind: "request", request_id: requestId, method, params });
      const res = sent.find(m => m.kind === "response" && m.request_id === requestId);
      assert.ok(res, `Expected RPC response for ${method} (${requestId})`);
      return res;
    },
  };
}

// The shared host in a process of its own, the way connectSharedRuntime starts it, so that a
// signal can reach it and its Worker from outside. Resolves once a client is connected to it.
async function startHost(t, home) {
  const paths = sharedRuntimePaths(home);
  fs.mkdirSync(paths.directory, { recursive: true });
  const child = spawn(
    process.execPath,
    [sharedServerEntry, JSON.stringify({ rindHome: home }), "--rind-host-nonce=" + randomUUID()],
    {
      cwd: paths.directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, RIND_HOME: home },
    },
  );
  let stderr = "";
  child.stdout.resume();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => (stderr += chunk));
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  const client = await until(async () => {
    try {
      return await connectSharedRuntime({ rindHome: home, start: false });
    } catch {
      return null;
    }
  }, "the host to listen");
  t.after(() => client.close());
  await client.request("initialize");
  return {
    request: (method, params) => client.request(method, params),
    exited,
    stderr: () => stderr,
    record: async () => JSON.parse(await readFile(paths.record, "utf8")),
    log: async () => readFile(paths.log, "utf8"),
  };
}

const terminalEventsOf = page => page.result.events.filter(envelope => TERMINAL_EVENTS.has(envelope.event.type));

test("the stored turn state: a running turn becomes interrupted and keeps what resume needs; nothing else is rewritten", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rind-turn-interrupted-store-"));
  removeLater(t, root);
  const store = new JsonlSessionStore({ sessionDir: root, workspaceRoot: root });
  await store.initialize();
  await store.persistUserInput("Read the file.");
  const metaFile = path.join(store.sessionBasePath, "meta.json");
  const startedAt = "2026-12-15T16:20:12.053Z";

  await store.persistTurnState("turn-cut", "running", startedAt, 2);
  assert.equal(await store.markTurnInterrupted(), true);
  const marked = (await turnStateIn(root, store.sessionId));
  assert.equal(marked.status, "interrupted");
  assert.equal(marked.turn_id, "turn-cut", "the turn keeps its id: that is what resume picks up");
  assert.equal(marked.recovery_attempt, 2);
  assert.equal(marked.reason, TURN_INTERRUPTED_REASON);
  assert.ok(Date.parse(marked.ts) > Date.parse(startedAt), "the state says when it changed");
  assert.deepEqual(Object.keys(marked).sort(), ["reason", "recovery_attempt", "status", "ts", "turn_id"]);

  const reopened = new JsonlSessionStore({ sessionDir: root, sessionId: store.sessionId, workspaceRoot: root });
  await reopened.initialize();
  assert.equal((await reopened.getTurnState()).status, "interrupted", "a store of its own reads it back");

  // Already said: a second call changes nothing and writes nothing.
  const written = await readFile(metaFile, "utf8");
  assert.equal(await store.markTurnInterrupted(), false);
  assert.equal(await readFile(metaFile, "utf8"), written);

  // A turn that reached its own end is left exactly as it was.
  for (const status of ["completed", "failed", "cancelled"]) {
    await store.persistTurnState(`turn-${status}`, status);
    const settled = await readFile(metaFile, "utf8");
    assert.equal(await store.markTurnInterrupted(), false, status);
    assert.equal(await readFile(metaFile, "utf8"), settled, status);
  }

  await assert.rejects(store.markTurnInterrupted("  "), /requires a reason/);
});

const readFileCall = { id: "call-stuck", name: "read_file", arguments: { path: "notes.txt" } };

test("a Worker that stops while a turn is still unwinding leaves that turn interrupted on disk", { timeout: 60000 }, async t => {
  const home = await workerHome(t, () => readFileCall);
  const worker = await home.worker();
  const { session_id: sessionId } = await worker.createConversation({ enable_user_question: false });

  await startTurnStuckInCall(worker, sessionId);
  const running = await home.turnState(sessionId);
  assert.equal(running.status, "running");

  // What stops a Worker stops here too.
  await worker.close();

  const left = await home.turnState(sessionId);
  assert.equal(left.status, "interrupted");
  assert.equal(left.turn_id, running.turn_id);
  assert.equal(left.reason, TURN_INTERRUPTED_REASON);
  assert.ok(Date.parse(left.ts) >= Date.parse(running.ts));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(await home.turnState(sessionId), left, "nothing more is written for a turn that cannot unwind");
});

test("the next Worker to open a session marks the turn it finds running as interrupted, replays how that turn ended, and resumes it", { timeout: 60000 }, async t => {
  // The model asks for the file once; asked again after that, it is done.
  let askedForTheFile = false;
  const home = await workerHome(t, () => {
    if (askedForTheFile) return null;
    askedForTheFile = true;
    return readFileCall;
  });
  await writeFile(path.join(home.workspace, "notes.txt"), "Kept across the stop.\n");

  // What a Worker that dies mid-call leaves behind: a tool call nobody saw return, and a turn
  // still marked "running". The first Worker is kept from writing anything more, the way a dead
  // one is; the next Worker to come along finds the session as it was.
  const dead = await home.worker();
  const { session_id: sessionId } = await dead.createConversation({ enable_user_question: false });
  await startTurnStuckInCall(dead, sessionId);
  const running = await home.turnState(sessionId);
  assert.equal(running.status, "running");

  const next = await home.worker();
  const client = createMemoryClient(next);
  t.after(() => client.dispatcher.close());
  await client.rpc("initialize", {});

  // Until the session is opened for work, the file is as it was left, and the replay has no end
  // for the turn.
  const before = await client.rpc("session/replay", { session_id: sessionId, after_cursor: 0 });
  assert.equal(before.error, undefined);
  assert.equal((await home.turnState(sessionId)).status, "running");
  assert.equal(terminalEventsOf(before).length, 0);

  const container = await next.execution.start(sessionId);
  assert.equal(
    (await container.session_store.getTurnState()).status,
    "interrupted",
    "said as the session is opened, before any turn runs",
  );

  const marked = await home.turnState(sessionId);
  assert.equal(marked.status, "interrupted");
  assert.equal(marked.turn_id, running.turn_id);
  assert.equal(marked.reason, TURN_INTERRUPTED_REASON);
  const after = await client.rpc("session/replay", { session_id: sessionId, after_cursor: 0 });
  assert.equal(after.error, undefined);
  assert.deepEqual(terminalEventsOf(after).map(envelope => envelope.event), [
    {
      type: "turn_cancelled",
      session_id: sessionId,
      turn_id: running.turn_id,
      reason: TURN_INTERRUPTED_REASON,
    },
  ]);

  // The turn stays recoverable: the call that was cut short runs, and the turn completes.
  const events = [];
  for await (const event of next.execution.runTurn(sessionId, { resume: true })) {
    events.push(event);
  }
  const brief = events
    .map(event => `${event.type}${event.tool_call_id ? `(${event.tool_call_id})` : ""}${event.type === "turn_failed" ? `(${event.error})` : ""}`)
    .join(", ");
  assert.ok(events.some(event => event.type === "tool_result" && event.tool_call_id === "call-stuck"), `the pending call ran; events: ${brief}`);
  assert.ok(events.some(event => event.type === "turn_completed"), `the resumed turn completes; events: ${brief}`);
  const finished = await home.turnState(sessionId);
  assert.equal(finished.turn_id, running.turn_id);
  assert.equal(finished.status, "completed");

  // A turn that did reach its end is not something to resume.
  await assert.rejects(
    async () => {
      for await (const _event of next.execution.runTurn(sessionId, { resume: true })) {
        // nothing to collect
      }
    },
    /No recoverable turn is available/,
  );
});

test("host and Worker signalled together, as an upgrade does: every running turn ends cancelled on disk and the host stops in order", { timeout: 60000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-turn-stop-signalled-"));
  removeLater(t, home);
  const fixture = await startHoldableFixtureProvider();
  t.after(() => fixture.close());
  await configureFixtureHome(home, fixture.baseUrl);
  const workspace = path.join(home, "workspace");
  await mkdir(workspace, { recursive: true });
  const first = await startHost(t, home);
  const turnState = turnStateOf(home);

  const sessionIds = [];
  for (let index = 0; index < 2; index += 1) {
    sessionIds.push((await first.request("session/create", { workspace_root: workspace })).session_id);
  }
  fixture.model.hold = true;
  const prompts = sessionIds.map(session_id =>
    first.request("session/prompt", { session_id, input: "Start." }).then(() => null, error => error),
  );
  await until(
    async () => (await Promise.all(sessionIds.map(turnState))).every(state => state?.status === "running"),
    "both turns to be running",
  );
  const running = await Promise.all(sessionIds.map(turnState));

  // What stop_rind_stack does: one kill for every process that matches, host and Worker alike.
  const { pid, workerPid } = await first.record();
  process.kill(pid, "SIGTERM");
  try {
    process.kill(workerPid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  assert.deepEqual(await first.exited, { code: 0, signal: null }, `host stderr:\n${first.stderr()}`);
  assert.doesNotMatch(first.stderr(), /unhandled|uncaught/i, "no uncaught error in the host");

  for (const [index, sessionId] of sessionIds.entries()) {
    const state = await turnState(sessionId);
    assert.equal(state.status, "cancelled", `session ${sessionId}`);
    assert.equal(state.turn_id, running[index].turn_id, "the same turn, ended");
  }
  assert.match(await first.log(), /host stopped .*reason=SIGTERM/);
  for (const prompt of await Promise.all(prompts)) {
    assert.ok(prompt instanceof Error, "the connection was gone before the prompt could be answered");
  }
});

test("a Worker killed outright leaves its turn running; the next host still resumes it, under the same turn", { timeout: 90000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-turn-stop-killed-"));
  removeLater(t, home);
  const fixture = await startHoldableFixtureProvider();
  t.after(() => fixture.close());
  await configureFixtureHome(home, fixture.baseUrl);
  const workspace = path.join(home, "workspace");
  await mkdir(workspace, { recursive: true });
  const first = await startHost(t, home);
  const turnState = turnStateOf(home);

  const sessionId = (await first.request("session/create", { workspace_root: workspace })).session_id;
  fixture.model.hold = true;
  first.request("session/prompt", { session_id: sessionId, input: "Start." }).catch(() => {});
  await until(async () => (await turnState(sessionId))?.status === "running", "the turn to be running");
  const turnId = (await turnState(sessionId)).turn_id;

  const { workerPid } = await first.record();
  process.kill(workerPid, "SIGKILL");
  assert.deepEqual(await first.exited, { code: 0, signal: null }, `host stderr:\n${first.stderr()}`);
  assert.match(await first.log(), /host stopped .*reason=worker_exit/);
  assert.equal((await turnState(sessionId)).status, "running", "nothing was left that could write an end for the turn");

  const second = await startHost(t, home);

  // Only looked at, the session still reports what the file says.
  const looked = await second.request("session/replay", { session_id: sessionId, end: 0 });
  assert.equal(looked.hosted, false);
  assert.equal(looked.live_turn, null);
  assert.equal(looked.turn_state.status, "running");

  fixture.model.hold = false;
  const resumed = await second.request("session/prompt", { session_id: sessionId, resume: true });
  assert.equal(resumed.turn_id, turnId);
  const finished = await turnState(sessionId);
  assert.equal(finished.turn_id, turnId);
  assert.equal(finished.status, "completed");

  second.request("runtime/shutdown").catch(() => {});
  assert.deepEqual(await second.exited, { code: 0, signal: null }, `host stderr:\n${second.stderr()}`);
});
