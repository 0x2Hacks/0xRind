import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startSharedServer } from "../dist/client/shared-server.js";
import { configureFixtureHome } from "./helpers/fixture-provider.mjs";

const REQUEST_TIMEOUT_MS = 60_000;

// A client of the shared Runtime's socket: newline-delimited JSON, every request carrying
// the host token. Messages are kept with the moment each one arrived.
async function connectPeer(endpoint, token) {
  const socket = net.createConnection(endpoint);
  socket.setEncoding("utf8");
  const messages = [];
  const arrived = [];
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
      arrived.push(Date.now());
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
  function wait(predicate, timeoutMs = REQUEST_TIMEOUT_MS) {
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
  }
  return {
    messages,
    arrived,
    wait,
    async request(method, params = {}) {
      const id = nextId;
      nextId += 1;
      socket.write(`${JSON.stringify({ id, method, params, token })}\n`);
      const message = await wait(m => m.id === id);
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

// An OpenAI-chat-compatible SSE fixture whose model behaves like the members in the
// long-wait cases: it starts one bounded job with notify=manual, then collects the result
// with blocking task_control waits. The prompt says what it does next: how many waits to make
// (LOOP=n), whether it then moves on to other work (OTHER), whether it then waits again and
// how many times (AGAIN=m), and whether it then lists its tasks through task_control (LIST);
// a prompt with none of these gets a plain reply. Every decision is read off the conversation
// itself, never off a request count, so each session is independent.
async function startWaitLoopFixtureProvider({ script }) {
  const seenRequests = [];
  // When each request arrived: the observer only gets lifecycle events, so the model's own
  // requests are the clock for what the member did and when.
  const requestTimes = [];
  const nextCall = msgs => {
    const prompt = JSON.stringify(msgs.filter(m => m.role === "user"));
    const waits = Number((/LOOP=(\d+)/.exec(prompt) || [])[1] || 0);
    const again = Number((/AGAIN=(\d+)/.exec(prompt) || [])[1] || 0);
    const movesOn = prompt.includes("OTHER");
    const lists = prompt.includes("LIST");
    if (waits === 0 && !movesOn) return null;
    const calls = msgs
      .filter(m => m.role === "assistant" && Array.isArray(m.tool_calls))
      .flatMap(m => m.tool_calls);
    const argsOf = call => {
      try {
        return JSON.parse(call.function?.arguments || "{}");
      } catch {
        return {};
      }
    };
    const holds = calls.some(c => c.function?.name === "bash" && /HELD_JOB/.test(String(argsOf(c).command || "")));
    const taskControls = calls.filter(c => c.function?.name === "task_control");
    const waitsDone = taskControls.filter(c => argsOf(c).action === "wait").length;
    const movedOn = calls.some(c => c.function?.name === "bash" && !/HELD_JOB/.test(String(argsOf(c).command || "")));
    const listed = taskControls.some(c => argsOf(c).action === "list");
    if (!holds) {
      return {
        id: "call-hold",
        name: "bash",
        arguments: {
          command: `"${process.execPath.replace(/\\/g, "/")}" "${script.replace(/\\/g, "/")}"`,
          yield_time_ms: 0,
          notify: "manual",
        },
      };
    }
    if (waitsDone < waits || (movedOn && waitsDone < waits + again)) {
      const taskId = (JSON.stringify(msgs.filter(m => m.role === "tool")).match(/task_[0-9a-f]{32}/) || [])[0];
      return {
        id: `call-wait-${waitsDone}`,
        name: "task_control",
        arguments: { action: "wait", task_id: taskId, wait_ms: 1000 },
      };
    }
    if (movesOn && !movedOn) {
      // Other work that takes over a second, so the turn is still running well after it began.
      const seconds = 1.2;
      return {
        id: "call-other",
        name: "bash",
        arguments: {
          command: `"${process.execPath.replace(/\\/g, "/")}" -e "setTimeout(() => console.log('moved on'), ${seconds * 1000})"`,
        },
      };
    }
    if (lists && !listed) {
      return { id: "call-list", name: "task_control", arguments: { action: "list" } };
    }
    return null;
  };
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-fast" }, { id: "fixture-pro" }] }));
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
      requestTimes.push(Date.now());
      const call = nextCall(Array.isArray(body.messages) ? body.messages : []);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = payload =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...payload }] })}\n\n`);
      const finish = reason => {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: reason }],
            usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      };
      if (call) {
        chunk({
          delta: {
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              },
            ],
          },
          finish_reason: null,
        });
        finish("tool_calls");
      } else {
        chunk({ delta: { content: "Nothing more to do." }, finish_reason: null });
        finish("stop");
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    seenRequests,
    requestTimes,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test("Shared Runtime: a member held in a wait loop, in a session no window has open, is reported to observers once its waits pass the long-wait threshold, stops being reported when it is no longer waiting, and is never told", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-long-wait-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  const script = path.join(tmp, "HELD_JOB.mjs");
  const signalFile = path.join(tmp, "held-done.txt");
  await mkdir(rindHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  // A bounded job that ends when its signal file appears.
  await writeFile(
    script,
    [
      'import { existsSync } from "node:fs";',
      `const doneFile = ${JSON.stringify(signalFile)};`,
      "const timer = setInterval(() => {",
      "  if (existsSync(doneFile)) {",
      "    clearInterval(timer);",
      "    process.exit(0);",
      "  }",
      "}, 25);",
    ].join("\n"),
    "utf8",
  );
  const prevHome = process.env.RIND_HOME;
  const prevThreshold = process.env.RIND_LONG_WAIT_MS;
  process.env.RIND_HOME = rindHome;
  // A 1.5 s threshold, so the model's real 1 s waits cross it on the second hop.
  process.env.RIND_LONG_WAIT_MS = "1500";
  const fixture = await startWaitLoopFixtureProvider({ script });
  await configureFixtureHome(rindHome, fixture.baseUrl);
  const server = await startSharedServer({ rindHome });

  t.after(async () => {
    await server.close().catch(() => {});
    await fixture.close().catch(() => {});
    if (prevHome === undefined) delete process.env.RIND_HOME;
    else process.env.RIND_HOME = prevHome;
    if (prevThreshold === undefined) delete process.env.RIND_LONG_WAIT_MS;
    else process.env.RIND_LONG_WAIT_MS = prevThreshold;
    await rm(tmp, { recursive: true, force: true });
  });

  // A window creates the sessions and gives each a history, then closes: from here on nothing
  // has them open.
  let token = (await readFile(server.paths.token, "utf8")).trim();
  const window = await connectPeer(server.paths.endpoint, token);
  t.after(() => window.close());
  await window.request("initialize", {});
  const createSession = async () => {
    const sessionId = (await window.request("session/create", { workspace_root: workspace })).session_id;
    await window.request("session/prompt", { session_id: sessionId, input: "Turn one" });
    await window.wait(m => m.event?.event?.type === "turn_completed" && m.event.session_id === sessionId);
    return sessionId;
  };
  const brief = await createSession();
  const held = await createSession();
  const movedOn = await createSession();
  const listed = await createSession();
  const resumed = await createSession();
  window.close();

  // The agents service: an observer. It never opens a session.
  const observer = await connectPeer(server.paths.endpoint, token);
  t.after(() => observer.close());
  await observer.request("runtime/observe", {});

  // What the observer was told about one session, with the moment each message arrived.
  const eventsOf = (sessionId, type) =>
    observer.messages
      .map((message, index) => ({ at: observer.arrived[index], event: message.event?.event, envelope: message.event }))
      .filter(item => item.event?.type === type && item.envelope?.session_id === sessionId);
  const reports = sessionId =>
    eventsOf(sessionId, "long_wait_changed").map(item => ({
      at: item.at,
      waits: Array.isArray(item.event.long_wait) ? item.event.long_wait : [],
    }));
  // Shape only: the task id and the milliseconds differ from run to run.
  const shape = sessionId => reports(sessionId).map(item => item.waits.map(wait => wait.timed_out_waits));
  const turnEndedAt = sessionId => eventsOf(sessionId, "turn_completed")[0]?.at;
  // Every state the session list was pushed in for one session.
  const listStates = sessionId =>
    observer.messages
      .map((message, index) => ({ at: observer.arrived[index], message }))
      .filter(item => item.message.event?.kind === "runtime" && item.message.event.type === "sessions_changed")
      .map(item => ({
        at: item.at,
        entry: (item.message.event.sessions || []).find(item2 => item2.id === sessionId),
      }))
      .filter(item => item.entry);
  const until = async (predicate, what) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(false, `Timed out waiting for ${what}.`);
  };
  // The agents service replays a team delivery into the session; nothing else wakes it.
  const deliver = (sessionId, text) =>
    observer.request("rind/session/deliver", { session_id: sessionId, text });

  // 1) Below the threshold: one timed-out wait, and nothing is ever said about it.
  await deliver(brief, "Wait for the job. LOOP=1");
  await until(() => turnEndedAt(brief) !== undefined, "the short turn to end");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(shape(brief), []);
  const briefStates = listStates(brief);
  assert.ok(briefStates.some(item => item.entry.turn === "running"), "the observer saw the turn run");
  assert.ok(
    briefStates.every(item => !("longWait" in item.entry) || item.entry.longWait === null || item.entry.longWait === undefined),
    "the session list never carried a long wait",
  );
  assert.equal((await observer.request("runtime/sessions")).sessions.find(item => item.id === brief)?.longWait ?? null, null);

  // 2) Past the threshold: reported when the second wait ends, again after the third, and the
  //    report that clears it belongs to the end of the turn.
  await deliver(held, "Wait for the job. LOOP=3");
  await until(() => shape(held).length === 3 && turnEndedAt(held) !== undefined, "the report, its refresh, its clearance and the end of the turn");
  assert.deepEqual(shape(held), [[2], [3], []]);
  const [first, second, cleared] = reports(held);
  assert.match(first.waits[0].task_id, /^task_[0-9a-f]{32}$/);
  assert.equal(second.waits[0].task_id, first.waits[0].task_id);
  assert.ok(first.waits[0].waited_ms >= 1500, `the first report comes from two real 1 s waits (got ${first.waits[0].waited_ms}ms)`);
  assert.ok(second.waits[0].waited_ms > first.waits[0].waited_ms + 800, "the refresh carries the next hop");
  assert.match(first.waits[0].command, /HELD_JOB\.mjs"$/);
  assert.ok(
    Math.abs(cleared.at - turnEndedAt(held)) < 1500,
    `the clearance belongs to the end of the turn (came ${turnEndedAt(held) - cleared.at}ms before it)`,
  );
  const heldStates = listStates(held);
  assert.deepEqual(
    heldStates.filter(item => item.entry.longWait?.length).map(item => [item.entry.turn, item.entry.longWait[0].timed_out_waits]),
    [["running", 2], ["running", 3]],
    "the session list showed the wait at the threshold and at the next hop, only while the turn ran",
  );
  assert.equal(heldStates.at(-1).entry.turn, "idle");
  assert.equal(heldStates.at(-1).entry.longWait ?? null, null, "and shows nothing once the turn is over");

  // 3) The turn moves on to other work: the wait is over, and that alone clears it, long
  //    before the turn ends.
  await deliver(movedOn, "Wait for the job, then do something else. LOOP=2 OTHER");
  await until(() => shape(movedOn).length === 2 && turnEndedAt(movedOn) !== undefined, "the report, its clearance and the end of the turn");
  assert.deepEqual(shape(movedOn), [[2], []]);
  assert.ok(
    turnEndedAt(movedOn) - reports(movedOn)[1].at > 800,
    `moving on cleared the wait at once (${turnEndedAt(movedOn) - reports(movedOn)[1].at}ms before the turn ended)`,
  );
  assert.equal(listStates(movedOn).at(-1).entry.longWait ?? null, null);

  // The moment of the first request that showed the model the result of one of its calls:
  // when it was first in a position to decide what to do next.
  const promptOf = body => JSON.stringify((Array.isArray(body.messages) ? body.messages : []).filter(m => m.role === "user"));
  const firstSaw = (text, callId) => {
    const index = fixture.seenRequests.findIndex(
      body => promptOf(body).includes(text) && (body.messages || []).some(m => m.role === "tool" && m.tool_call_id === callId),
    );
    return index < 0 ? undefined : fixture.requestTimes[index];
  };

  // 3b) Other work, then a task_control that is not a wait: the other work cleared the label,
  //     and listing tasks does not bring it back. The task's waits are still past the
  //     threshold; only a wait says that the turn is waiting.
  await deliver(listed, "Wait for the job, then do something else, then list the tasks. LOOP=2 OTHER LIST");
  await until(() => shape(listed).length === 2 && turnEndedAt(listed) !== undefined, "the report, its clearance and the end of the turn");
  await until(() => firstSaw("list the tasks", "call-list") !== undefined, "the fixture to see the list answered");
  assert.deepEqual(shape(listed), [[2], []]);
  const choseListAt = firstSaw("list the tasks", "call-other");
  assert.ok(choseListAt !== undefined, "the member did the other work");
  assert.ok(reports(listed)[1].at < choseListAt, "the clearance belongs to the other work, before the list was even asked for");

  // 3c) Other work, then a wait again: the wait lifts the label as soon as it is requested,
  //     since the turn waits from then on, and its result carries the next hop.
  await deliver(resumed, "Wait for the job, then do something else, then wait once more. LOOP=2 OTHER AGAIN=1");
  await until(() => shape(resumed).length === 5 && turnEndedAt(resumed) !== undefined, "the report, its clearance, its return, its refresh and the end of the turn");
  await until(() => firstSaw("wait once more", "call-wait-2") !== undefined, "the fixture to see the last wait answered");
  assert.deepEqual(shape(resumed), [[2], [], [2], [3], []]);
  const choseAgainAt = firstSaw("wait once more", "call-other");
  const afterAgainAt = firstSaw("wait once more", "call-wait-2");
  const [, , returned, refreshed] = reports(resumed);
  assert.ok(choseAgainAt !== undefined && afterAgainAt !== undefined, "the member waited once more and the wait was answered");
  assert.ok(
    returned.at - choseAgainAt >= 0 && returned.at - choseAgainAt < 700,
    `the label came back as the wait was requested (${returned.at - choseAgainAt}ms after the model chose it)`,
  );
  assert.ok(refreshed.at - returned.at > 800, "the refresh carries the next hop, a full wait later");
  assert.ok(Math.abs(refreshed.at - afterAgainAt) < 500, `the refresh belongs to the result of that wait (${refreshed.at - afterAgainAt}ms from the next request)`);
  assert.equal(listStates(resumed).at(-1).entry.longWait ?? null, null);

  // 4) The model itself was never told: none of its requests carries a word about it, and the
  //    session list for a session below the threshold never grew a field.
  assert.ok(fixture.seenRequests.length >= 20, `the fixture answered every completion (got ${fixture.seenRequests.length})`);
  assert.doesNotMatch(JSON.stringify(fixture.seenRequests), /long_wait|waited_ms|timed_out_waits|wait_timed_out/);
  const sessions = (await observer.request("runtime/sessions")).sessions;
  assert.equal(sessions.length, 5);
  assert.ok(sessions.every(item => item.longWait == null), "nothing is waiting now");
});
