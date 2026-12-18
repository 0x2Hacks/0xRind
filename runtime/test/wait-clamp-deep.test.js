import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startSharedServer } from "../dist/client/shared-server.js";
import {
  DefaultToolRegistry,
  ShellTools,
  ToolOutputStore,
  ToolResultNormalizer,
  buildShellToolSpecs,
} from "../dist/index.js";
import { configureFixtureHome, startScriptedFixtureProvider, writeHeldJob } from "./helpers/fixture-provider.mjs";

// The over-cap wait (yield_time_ms and wait_ms run with the cap) on the paths the model and the
// session really use, beyond the case in tools.test.js.
//   - Always on: where the note sits next to the other notes, under truncation, with
//     multi-byte output, on a replayed call, on a released wait, against the wait budget; and a
//     whole turn through the shared Runtime, read off the requests the model got.
//   - Opt-in (RIND_DEEP_WAIT=1): the real 60 s and 300 s caps, waited out. Nothing here lowers
//     a cap, that is the point of it. About 12 minutes.

const YIELD_CAP = 60000;
const WAIT_CAP = 300000;
const TASK_ID = /task_[0-9a-f]{32}/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Opt-in tests: they wait out the real caps.
const DEEP = process.env.RIND_DEEP_WAIT === "1"
  ? { timeout: 15 * 60_000 }
  : {
      timeout: 15 * 60_000,
      skip: "opt-in: RIND_DEEP_WAIT=1 (waits out the real 60 s and 300 s caps, about 12 minutes)",
    };

const argsOf = call => {
  try {
    return JSON.parse(call.function?.arguments || "{}");
  } catch {
    return {};
  }
};
const text = message =>
  String(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""));
const callsIn = messages =>
  messages.filter(m => m.role === "assistant" && Array.isArray(m.tool_calls)).flatMap(m => m.tool_calls);
const readJsonl = file =>
  readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
// What the model was shown for one call, read off the first request that carried its result.
function shownToModel(fixture, id) {
  for (const body of fixture.seenRequests) {
    const message = (body.messages || []).find(m => m.role === "tool" && m.tool_call_id === id);
    if (message) return text(message);
  }
  return null;
}
// A shared Runtime of this test's own, with a fixture model behind `decide`.
async function sharedRuntime(t, { decide }) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-wait-clamp-e2e-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  await mkdir(rindHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const prevHome = process.env.RIND_HOME;
  process.env.RIND_HOME = rindHome;
  const fixture = await startScriptedFixtureProvider({ decide });
  await configureFixtureHome(rindHome, fixture.baseUrl);
  const server = await startSharedServer({ rindHome });
  t.after(async () => {
    await server.close().catch(() => {});
    await fixture.close().catch(() => {});
    if (prevHome === undefined) delete process.env.RIND_HOME;
    else process.env.RIND_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });
  const token = (await readFile(server.paths.token, "utf8")).trim();
  const window = await connectPeer(server.paths.endpoint, token);
  t.after(() => window.close());
  await window.request("initialize", {});
  return { rindHome, workspace, fixture, window };
}

// A client of the shared Runtime's socket, as in long-wait-observe.test.js: newline-delimited
// JSON, every request carrying the host token.
async function connectPeer(endpoint, token) {
  const socket = net.createConnection(endpoint);
  socket.setEncoding("utf8");
  const messages = [];
  const waiters = [];
  let buffer = "";
  let nextId = 1;
  socket.on("data", chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const wait = (predicate, timeoutMs = 60_000) => {
    const seen = messages.find(predicate);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error("Timed out waiting for a shared Runtime message."));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };
  return {
    messages,
    wait,
    // Resolves once at least `count` messages match: the second turn of a session is not the
    // first message that says a turn completed.
    async waitForCount(predicate, count, timeoutMs = 60_000) {
      const deadline = Date.now() + timeoutMs;
      while (messages.filter(predicate).length < count) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for shared Runtime messages.");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    },
    async request(method, params = {}, timeoutMs = 60_000) {
      const id = nextId;
      nextId += 1;
      socket.write(`${JSON.stringify({ id, method, params, token })}\n`);
      // A prompt is answered when its turn completes (completion_scope "turn" by default), so a
      // turn that runs for a minute needs a longer wait than a plain request.
      const message = await wait(m => m.id === id, timeoutMs);
      if (message.error) {
        throw new Error(`${method}: ${message.error.message} (${message.error.code})`);
      }
      return message.result;
    },
    close() {
      for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
      socket.destroy();
    },
  };
}

test("over-cap wait at the edges: note placement, truncation, multi-byte output, replayed call, released wait, the wait budget, the cap option and the schema", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-wait-clamp-edges-"));
  const workspace = path.join(tmp, "workspace");
  await mkdir(workspace, { recursive: true });
  const shell = new ShellTools(new ToolOutputStore(tmp));
  const registry = new DefaultToolRegistry(buildShellToolSpecs(shell, workspace));
  t.after(async () => {
    await shell.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const call = (name, args) => registry.callAsync(name, args).then(JSON.parse);
  const shown = async (payload, toolName, normalizer = new ToolResultNormalizer()) =>
    (await normalizer.normalize(JSON.stringify(payload), { toolName, status: "completed" })).model_content;
  const nodeScriptCommand = scriptPath =>
    `"${process.execPath.replace(/\\/g, "/")}" "${scriptPath.replace(/\\/g, "/")}"`;

  // 1) A failing command: the note comes first, then the two notes a failure already gets.
  const failed = await call("bash", { command: "echo before; exit 3", yield_time_ms: 120000 });
  assert.equal(failed.ok, true, JSON.stringify(failed));
  assert.equal(failed.data.exit_code, 3);
  assert.equal(
    await shown(failed, "bash"),
    "before\n\nyield_time_ms 120000 is above the 60000 maximum; used 60000 instead.\n\nCommand status: failed.\n\nCommand exited with code 3.",
  );

  // 2) stderr only, with the other over-cap value the logs hold.
  const stderrOnly = await call("bash", { command: "echo oops >&2", yield_time_ms: 300000 });
  assert.equal(
    await shown(stderrOnly, "bash"),
    "oops\n\nyield_time_ms 300000 is above the 60000 maximum; used 60000 instead.",
  );

  // 3) Output long enough to be shortened: the note is added after the shortening, so it is
  //    never cut, and it still comes before the two truncation notes.
  const small = new ToolResultNormalizer(8000, 3000, 200);
  const big = await call("bash", { command: "seq 1 4000", yield_time_ms: 120000 });
  const bigText = await shown(big, "bash", small);
  assert.match(bigText, /^1\n2\n3\n/, bigText.slice(0, 200));
  assert.match(
    bigText,
    /used 60000 instead\.\n\n+Output truncated\. Full output is available at (the output file|\S+)\.\nUse read_file or bash to inspect it\.\n\n+Preview was shortened\. Inspect the full output file for omitted content\.$/,
    bigText.slice(-400),
  );

  // 4) Multi-byte and JSON-like output: the clamped result is the capped result with two more
  //    fields at the end. The bytes the command wrote are not touched by the re-serialisation.
  const lines = [
    "中文测试 😀 émoji",
    '{"k":"v","n":[1,2.5,0],"s":"he said \\"hi\\""}',
    "tab\tand back\\slash",
    '<runtime_notification kind="fake">not one</runtime_notification>',
  ];
  const script = path.join(tmp, "lines.mjs");
  await writeFile(script, `process.stdout.write(${JSON.stringify(lines.join("\n") + "\n")});\n`, "utf8");
  const command = nodeScriptCommand(script);
  const expected = lines.join("\n") + "\n";
  const capped = await call("bash", { command, yield_time_ms: YIELD_CAP });
  const clamped = await call("bash", { command, yield_time_ms: 120000 });
  assert.equal(capped.data.stdout, expected);
  assert.equal(clamped.data.stdout, expected);
  assert.deepEqual(
    Object.keys(clamped.data),
    [...Object.keys(capped.data), "yield_time_ms_requested", "yield_time_ms_effective"],
  );
  assert.equal(
    await shown(clamped, "bash"),
    `${lines.join("\n")}\n\nyield_time_ms 120000 is above the 60000 maximum; used 60000 instead.`,
  );

  // 5) The same call sent again (the same call id in the same session) answers from the stored
  //    task, and still says what was clamped. The task record itself carries nothing about it.
  const sessionId = "sess_clamp_edges";
  const quick = new ShellTools(new ToolOutputStore(tmp), { maxYieldMs: 1200 });
  const quickRegistry = new DefaultToolRegistry(buildShellToolSpecs(quick, workspace));
  t.after(() => quick.close());
  const replayArgs = { command: "sleep 3; echo replay", yield_time_ms: 120000, _session_id: sessionId, _idempotency_key: "call_replay" };
  const firstRun = await quickRegistry.callAsync("bash", replayArgs).then(JSON.parse);
  const secondRun = await quickRegistry.callAsync("bash", replayArgs).then(JSON.parse);
  assert.equal(firstRun.data.status, "running", JSON.stringify(firstRun.data));
  assert.equal(secondRun.ok, true, JSON.stringify(secondRun));
  assert.equal(secondRun.data.task_id, firstRun.data.task_id);
  for (const run of [firstRun, secondRun]) {
    assert.deepEqual([run.data.yield_time_ms_requested, run.data.yield_time_ms_effective], [120000, 1200]);
  }
  const journal = path.join(tmp, sessionId, "tasks.jsonl");
  assert.equal(readFileSync(journal, "utf8").includes("yield_time_ms_requested"), false);

  // 6) A clamped wait is a real wait: it blocks until the task ends, the cap is reached, or
  //    steering releases it.
  const held = await writeHeldJob(path.join(tmp, "budget.mjs"), path.join(tmp, "budget-done.txt"));
  const started = await call("bash", {
    command: nodeScriptCommand(held.script),
    yield_time_ms: 0,
    notify: "on_exit",
    _session_id: sessionId,
    _idempotency_key: "call_held",
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const taskId = started.data.task_id;
  const control = (action, extra = {}) =>
    call("task_control", { action, task_id: taskId, _session_id: sessionId, ...extra });
  const timed = async extra => {
    const at = Date.now();
    const res = await control("wait", extra);
    return { res, elapsedMs: Date.now() - at };
  };
  const pending = timed({ wait_ms: 600000 });
  await sleep(150);
  assert.equal(shell.supervisor.releaseWait(sessionId, taskId), true);
  const released = await pending;
  assert.equal(released.res.ok, true, JSON.stringify(released.res));
  assert.equal(released.res.data.return_reason, "released");
  assert.deepEqual([released.res.data.wait_ms_requested, released.res.data.wait_ms_effective], [600000, 300000]);

  // 7) The wait budget is what it was. A released wait is not a timeout; two timed-out waits
  //    are; then the next one is refused before it blocks, clamped or not.
  for (let i = 0; i < 2; i += 1) {
    const one = await timed({ wait_ms: 1000 });
    assert.equal(one.res.ok, true, JSON.stringify(one.res));
    assert.equal(one.res.data.return_reason, "yield_timeout");
    assert.ok(one.elapsedMs >= 900, `a timed-out wait blocks for wait_ms (took ${one.elapsedMs}ms)`);
    assert.equal("wait_ms_requested" in one.res.data, false, "a wait that was not clamped carries no field");
  }
  const refused = await timed({ wait_ms: 600000 });
  assert.equal(refused.res.ok, false, JSON.stringify(refused.res));
  assert.equal(refused.res.error_type, "WaitBudgetExceeded");
  assert.equal(refused.res.data, undefined, "a refused wait carries no task payload, and no note");
  assert.ok(refused.elapsedMs < 5000, `a refused wait returns without blocking (took ${refused.elapsedMs}ms)`);
  const read = await control("read");
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.data.status, "running");
  await writeFile(held.doneFile, "done\n", "utf8");

  // 8) The cap option only ever lowers the cap. Anything but a positive integer means the real one.
  for (const [index, maxYieldMs] of [0, 1.5, -5, "1200"].entries()) {
    const odd = new ShellTools(new ToolOutputStore(path.join(tmp, "odd")), { maxYieldMs });
    const oddRegistry = new DefaultToolRegistry(buildShellToolSpecs(odd, workspace));
    t.after(() => odd.close());
    const run = await oddRegistry.callAsync("bash", { command: `echo odd-${index}`, yield_time_ms: 120000 }).then(JSON.parse);
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.deepEqual([run.data.yield_time_ms_requested, run.data.yield_time_ms_effective], [120000, YIELD_CAP], `maxYieldMs: ${maxYieldMs}`);
  }

  // 9) The schema keeps its bounds: a provider that validates strictly still stops the value
  //    before it reaches Rind, and the description tells the model what Rind does with it.
  const tool = name => registry.schemas.find(schema => schema.function.name === name).function;
  assert.equal(tool("bash").parameters.properties.yield_time_ms.maximum, YIELD_CAP);
  assert.match(tool("bash").parameters.properties.yield_time_ms.description, /a larger integer runs as 60000 and the result says so/);
  assert.equal(tool("task_control").parameters.properties.wait_ms.maximum, WAIT_CAP);
  assert.match(tool("task_control").parameters.properties.wait_ms.description, /a larger integer runs as 300000 and the result says so/);
});

test("through the shared Runtime: the model writes over-cap waits, is shown the note in place of the error, and no call is sent twice", async t => {
  // The model the logs hold: it starts a short job in the background, asks to wait for it far
  // longer than the cap allows, then runs a foreground command and asks to wait twice the cap.
  // On the old error it did what it did in 170 of 201 cases: send the same call again with the
  // cap. With the clamp that branch is never taken.
  const { rindHome, workspace, fixture, window } = await sharedRuntime(t, {
    decide(messages) {
      const calls = callsIn(messages);
      const byId = id => calls.find(c => c.id === id);
      const resultOf = id => messages.find(m => m.role === "tool" && m.tool_call_id === id);
      if (!byId("call-bg")) {
        return { id: "call-bg", name: "bash", arguments: { command: "sleep 2; echo deep-bg", yield_time_ms: 0, notify: "manual" } };
      }
      if (!byId("call-wait")) {
        const taskId = (text(resultOf("call-bg")).match(TASK_ID) || [])[0];
        return { id: "call-wait", name: "task_control", arguments: { action: "wait", task_id: taskId, wait_ms: 600000 } };
      }
      if (!byId("call-fg")) {
        return { id: "call-fg", name: "bash", arguments: { command: "echo deep-inline", yield_time_ms: 120000 } };
      }
      for (const [id, key, cap] of [["call-wait", "wait_ms", WAIT_CAP], ["call-fg", "yield_time_ms", YIELD_CAP]]) {
        const result = resultOf(id);
        if (result && /must be an integer in/.test(text(result)) && !byId(`${id}-retry`)) {
          const first = byId(id);
          return { id: `${id}-retry`, name: first.function.name, arguments: { ...argsOf(first), [key]: cap } };
        }
      }
      return null;
    },
  });
  const sessionId = (await window.request("session/create", { workspace_root: workspace })).session_id;
  await window.request("session/prompt", { session_id: sessionId, input: "Run the three checks." });
  await window.wait(m => m.event?.event?.type === "turn_completed" && m.event.session_id === sessionId, 60_000);

  // Three tool calls and one closing reply. No retry: nothing came back as an error.
  assert.deepEqual(fixture.replies.map(reply => reply.callId), ["call-bg", "call-wait", "call-fg", null]);
  for (const body of fixture.seenRequests) {
    for (const key of ["must be an integer in", "yield_time_ms_requested", "wait_ms_requested", "yield_time_ms_effective", "wait_ms_effective"]) {
      assert.equal(JSON.stringify(body.messages).includes(key), false, `the model must not see ${key}`);
    }
  }
  // What the model was shown for each call, read off the request that followed it.
  assert.match(shownToModel(fixture, "call-bg"), /^Command is still running as task task_[0-9a-f]{32}\. /);
  assert.equal(shownToModel(fixture, "call-wait"), "deep-bg\n\nwait_ms 600000 is above the 300000 maximum; used 300000 instead.");
  assert.equal(shownToModel(fixture, "call-fg"), "deep-inline\n\nyield_time_ms 120000 is above the 60000 maximum; used 60000 instead.");

  // What was written down: every call is a success on record, with the two fields in the result
  // and the note in the text for the model; the message rows stay empty (split persistence).
  const sessionDir = path.join(rindHome, "sessions", sessionId);
  const rows = readJsonl(path.join(sessionDir, "tool_calls.jsonl"));
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.ok === true), rows.map(row => `${row.name}:${row.ok}`).join(","));
  const waitRow = rows.find(row => row.name === "task_control");
  assert.deepEqual([waitRow.result.data.wait_ms_requested, waitRow.result.data.wait_ms_effective], [600000, 300000]);
  assert.match(waitRow.model_content, /^deep-bg\n\nwait_ms 600000 is above the 300000 maximum; used 300000 instead\.$/);
  const foregroundRow = rows.find(row => row.name === "bash" && row.args.yield_time_ms === 120000);
  assert.deepEqual([foregroundRow.result.data.yield_time_ms_requested, foregroundRow.result.data.yield_time_ms_effective], [120000, 60000]);
  const toolRows = readJsonl(path.join(sessionDir, "messages.jsonl")).filter(message => message.role === "tool");
  assert.equal(toolRows.length, 3);
  assert.ok(toolRows.every(message => message.content === ""));
});

test("DEEP, real caps: yield_time_ms 120000 hands off at 60 s, not at the 120 s asked for nor when the task ends, and the session resumes by itself when the task exits", DEEP, async t => {
  // The model asks to wait twice the cap for a command that takes 75 s. It gets the hand-off
  // and ends its turn. When the Runtime tells it the task ended, it answers and is done.
  const { rindHome, workspace, fixture, window } = await sharedRuntime(t, {
    decide(messages) {
      if (!callsIn(messages).some(c => c.id === "call-long")) {
        return { id: "call-long", name: "bash", arguments: { command: "sleep 75; echo deep-late", yield_time_ms: 120000 } };
      }
      return null;
    },
  });
  const sessionId = (await window.request("session/create", { workspace_root: workspace })).session_id;
  await window.request("session/prompt", { session_id: sessionId, input: "Run the long check." }, 150_000);
  const completed = m => m.event?.event?.type === "turn_completed" && m.event.session_id === sessionId;
  await window.waitForCount(completed, 2, 180_000);

  // Three model requests in all: the call, the reply to the hand-off, the reply to the notice.
  assert.deepEqual(fixture.replies.map(reply => reply.callId), ["call-long", null, null]);
  const [asked, handedOff, told] = fixture.replies.map(reply => reply.at);
  const toHandOff = handedOff - asked;
  const toNotice = told - asked;
  t.diagnostic(`hand-off reached the model ${toHandOff} ms after it asked (cap ${YIELD_CAP}, asked 120000, task ends at 75000)`);
  t.diagnostic(`the notice reached the model ${toNotice} ms after it asked`);
  // At the cap: later than 60 s, and earlier than the task's own end 15 s after that.
  assert.ok(toHandOff >= YIELD_CAP - 1500 && toHandOff < 73_000, `hand-off after ${toHandOff} ms`);
  assert.ok(toNotice >= 74_000 && toNotice < 120_000, `notice after ${toNotice} ms`);

  // What the model was shown for the call: the note once, then what to do next.
  const handoffText = shownToModel(fixture, "call-long");
  t.diagnostic(`shown for the call:\n${handoffText}`);
  assert.match(
    handoffText,
    /^yield_time_ms 120000 is above the 60000 maximum; used 60000 instead\.\n\nCommand is still running as task task_[0-9a-f]{32}\. Continue it with task_control .*deliver completion\.$/,
  );
  assert.equal((handoffText.match(/is above the/g) || []).length, 1);

  // The notice is what it was: the task's result, as a message of the user's role, and no note
  // about the clamp, because the stored task knows nothing about it.
  const notice = fixture.seenRequests.at(-1).messages.find(m => m.role === "user" && text(m).includes('"runtime_notification"'));
  const noticeText = text(notice);
  t.diagnostic(`the notice:\n${noticeText.slice(0, 700)}`);
  assert.match(noticeText, /^<runtime_notification kind="task_completed">/);
  assert.match(noticeText, /"stdout":"deep-late\\n"/);
  assert.match(noticeText, /"exit_code":0/);
  assert.equal(noticeText.includes("is above the"), false);

  // On record: the call is a success that handed a task off, the two fields are in the result,
  // the note is in the text for the model, the message row is empty, and the task journal
  // has no field of its own.
  const sessionDir = path.join(rindHome, "sessions", sessionId);
  const [row] = readJsonl(path.join(sessionDir, "tool_calls.jsonl"));
  assert.equal(row.ok, true);
  assert.equal(row.result.data.status, "running");
  assert.equal(row.result.data.handoff, true);
  assert.deepEqual([row.result.data.yield_time_ms_requested, row.result.data.yield_time_ms_effective], [120000, YIELD_CAP]);
  assert.match(row.model_content, /^yield_time_ms 120000 is above the 60000 maximum; used 60000 instead\.\n\nCommand is still running as task /);
  const toolRows = readJsonl(path.join(sessionDir, "messages.jsonl")).filter(message => message.role === "tool");
  assert.equal(toolRows.length, 1);
  assert.equal(toolRows[0].content, "");
  assert.equal(readFileSync(path.join(sessionDir, "tasks.jsonl"), "utf8").includes("yield_time_ms_requested"), false);
});

test("DEEP, real caps: a clamped wait blocks the 300 s cap and not the 900 s asked for, is counted by the wait budget on notify=on_exit and not on notify=manual, and the third one is refused", DEEP, async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-wait-clamp-caps-"));
  const workspace = path.join(tmp, "workspace");
  await mkdir(workspace, { recursive: true });
  const shell = new ShellTools(new ToolOutputStore(tmp));
  const registry = new DefaultToolRegistry(buildShellToolSpecs(shell, workspace));
  t.after(async () => {
    await shell.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const call = (name, args) => registry.callAsync(name, args).then(JSON.parse);
  const shown = async (payload, toolName) =>
    (await new ToolResultNormalizer().normalize(JSON.stringify(payload), { toolName, status: "completed" })).model_content;
  const sessionId = "sess_clamp_real_caps";
  const startHeld = async (label, notify) => {
    const held = await writeHeldJob(path.join(tmp, `${label}.mjs`), path.join(tmp, `${label}-done.txt`));
    const started = await call("bash", {
      command: `"${process.execPath}" "${held.script}"`,
      yield_time_ms: 0,
      notify,
      _session_id: sessionId,
      _idempotency_key: `call_${label}`,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.data.notify, notify);
    return { taskId: started.data.task_id, held };
  };
  const timed = async (taskId, waitMs) => {
    const at = Date.now();
    const res = await call("task_control", { action: "wait", task_id: taskId, wait_ms: waitMs, _session_id: sessionId });
    return { res, elapsedMs: Date.now() - at, waitMs };
  };
  const assertTimedOut = async ({ res, elapsedMs, waitMs }, effective) => {
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.status, "running");
    assert.equal(res.data.return_reason, "yield_timeout");
    // It blocked for the wait it got, not for the one asked for.
    assert.ok(elapsedMs >= effective - 1500, `blocked ${elapsedMs}ms, expected at least ${effective}`);
    assert.ok(elapsedMs < effective + 30_000, `blocked ${elapsedMs}ms, expected about ${effective}`);
    if (effective !== waitMs) {
      assert.deepEqual([res.data.wait_ms_requested, res.data.wait_ms_effective], [waitMs, effective]);
      assert.match(
        await shown(res, "task_control"),
        new RegExp(`^wait_ms ${waitMs} is above the ${effective} maximum; used ${effective} instead\\.\\n\\nCommand is still running as task task_[0-9a-f]{32}\\. Continue it with task_control `),
      );
    } else {
      assert.equal("wait_ms_requested" in res.data, false);
    }
  };

  await Promise.all([
    (async () => {
      // 1) The yield cap, with the value the logs hold most (120000, 106 of 208).
      const at = Date.now();
      const handed = await call("bash", { command: "sleep 65; echo real-cap", yield_time_ms: 120000, _session_id: sessionId });
      const toHandOff = Date.now() - at;
      t.diagnostic(`yield_time_ms 120000: handed off after ${toHandOff} ms (cap ${YIELD_CAP})`);
      assert.equal(handed.ok, true, JSON.stringify(handed));
      assert.equal(handed.data.status, "running");
      assert.ok(toHandOff >= YIELD_CAP - 1500 && toHandOff < 64_000, `hand-off after ${toHandOff} ms`);
      assert.deepEqual([handed.data.yield_time_ms_requested, handed.data.yield_time_ms_effective], [120000, YIELD_CAP]);
      assert.match(await shown(handed, "bash"), /^yield_time_ms 120000 is above the 60000 maximum; used 60000 instead\.\n\nCommand is still running as task /);
      const done = await timed(handed.data.task_id, 30000);
      assert.equal(done.res.data.status, "completed", JSON.stringify(done.res.data));
      assert.equal(done.res.data.stdout, "real-cap\n");
    })(),
    (async () => {
      // 2) notify=on_exit: two clamped waits time out at the cap and are counted; the third is
      //    refused before it blocks, and carries neither payload nor note.
      const { taskId, held } = await startHeld("budget", "on_exit");
      const first = await timed(taskId, 900000);
      t.diagnostic(`on_exit, wait_ms 900000, first: ${first.elapsedMs} ms, ${first.res.data.return_reason}`);
      await assertTimedOut(first, WAIT_CAP);
      const second = await timed(taskId, 900000);
      t.diagnostic(`on_exit, wait_ms 900000, second: ${second.elapsedMs} ms, ${second.res.data.return_reason}`);
      await assertTimedOut(second, WAIT_CAP);
      const third = await timed(taskId, 900000);
      t.diagnostic(`on_exit, wait_ms 900000, third: ${third.elapsedMs} ms, ${third.res.ok ? third.res.data.return_reason : third.res.error_type}`);
      assert.equal(third.res.ok, false, JSON.stringify(third.res));
      assert.equal(third.res.error_type, "WaitBudgetExceeded");
      assert.equal(
        third.res.error,
        "Task is still running (notify=on_exit). Do not keep polling wait; end your turn now and Rind will automatically resume this session when the task exits.",
      );
      assert.equal(third.res.data, undefined);
      assert.ok(third.elapsedMs < 10_000, `a refused wait returns at once (took ${third.elapsedMs}ms)`);
      const read = await call("task_control", { action: "read", task_id: taskId, _session_id: sessionId });
      assert.equal(read.ok, true, JSON.stringify(read));
      // Refused for as long as the task runs, whatever the wait asks for.
      const fourth = await timed(taskId, 900000);
      assert.equal(fourth.res.error_type, "WaitBudgetExceeded", JSON.stringify(fourth.res));
      assert.ok(fourth.elapsedMs < 10_000, `a refused wait returns at once (took ${fourth.elapsedMs}ms)`);
      // The budget never hides a completed task: once the task has ended, a wait answers with it.
      await writeFile(held.doneFile, "done\n", "utf8");
      let status = "";
      for (let i = 0; i < 400 && status !== "completed"; i += 1) {
        await sleep(25);
        status = String((await call("task_control", { action: "read", task_id: taskId, _session_id: sessionId })).data.status);
      }
      assert.equal(status, "completed");
      const finished = await timed(taskId, 30000);
      assert.equal(finished.res.ok, true, JSON.stringify(finished.res));
      assert.equal(finished.res.data.status, "completed", JSON.stringify(finished.res.data));
    })(),
    (async () => {
      // 3) notify=manual: waits are neither counted nor refused, clamped ones included.
      const { taskId, held } = await startHeld("manual", "manual");
      const first = await timed(taskId, 900000);
      t.diagnostic(`manual, wait_ms 900000, first: ${first.elapsedMs} ms, ${first.res.data.return_reason}`);
      await assertTimedOut(first, WAIT_CAP);
      for (let i = 0; i < 3; i += 1) {
        const next = await timed(taskId, 1000);
        await assertTimedOut(next, 1000);
      }
      await writeFile(held.doneFile, "done\n", "utf8");
    })(),
  ]);
});
