import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startSharedServer } from "../dist/client/shared-server.js";
import { configureFixtureHome, startWaitLoopFixtureProvider, writeHeldJob } from "./helpers/fixture-provider.mjs";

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

test("Shared Runtime: a member held in a wait loop, in a session no window has open, is reported to observers once its waits pass the long-wait threshold, stops being reported when it is no longer waiting, and is never told", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-long-wait-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  // A bounded job that ends when its signal file appears.
  const { script } = await writeHeldJob(path.join(tmp, "HELD_JOB.mjs"), path.join(tmp, "held-done.txt"));
  await mkdir(rindHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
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

// The setting of the test above, for the cases in which a person steps into a wait: a shared
// Runtime with the long-wait threshold at 1.5 s, the fixture model, and an observer that plays
// the agents service. A session is created by a window that closes again, so nothing has it
// open when the member is woken.
async function observeLongWaits(t) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-long-wait-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  const { script } = await writeHeldJob(path.join(tmp, "HELD_JOB.mjs"), path.join(tmp, "held-done.txt"));
  await mkdir(rindHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const prevHome = process.env.RIND_HOME;
  const prevThreshold = process.env.RIND_LONG_WAIT_MS;
  process.env.RIND_HOME = rindHome;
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
  const token = (await readFile(server.paths.token, "utf8")).trim();
  const createSession = async () => {
    const window = await connectPeer(server.paths.endpoint, token);
    try {
      await window.request("initialize", {});
      const sessionId = (await window.request("session/create", { workspace_root: workspace })).session_id;
      await window.request("session/prompt", { session_id: sessionId, input: "Turn one" });
      await window.wait(m => m.event?.event?.type === "turn_completed" && m.event.session_id === sessionId);
      // The observer's copy of that turn is complete before the session is handed back, so
      // nothing of it can turn up after a delivery and pass for the woken turn's.
      await observer.wait(m => m.event?.event?.type === "turn_completed" && m.event.session_id === sessionId);
      return sessionId;
    } finally {
      window.close();
    }
  };
  const observer = await connectPeer(server.paths.endpoint, token);
  t.after(() => observer.close());
  await observer.request("runtime/observe", {});

  // What the observer was told about one session: where in its log each message is, when it
  // arrived, and what it said.
  const eventsOf = (sessionId, type) =>
    observer.messages
      .map((message, index) => ({ index, at: observer.arrived[index], event: message.event?.event, envelope: message.event }))
      .filter(item => item.event?.type === type && item.envelope?.session_id === sessionId)
      .map(item => ({ index: item.index, at: item.at, type, event: item.event }));
  const reports = sessionId =>
    eventsOf(sessionId, "long_wait_changed").map(item => ({
      at: item.at,
      waits: Array.isArray(item.event.long_wait) ? item.event.long_wait : [],
    }));
  // Shape only: the task id and the milliseconds differ from run to run.
  const shape = sessionId => reports(sessionId).map(item => item.waits.map(wait => wait.timed_out_waits));
  // How the turn that was woken last ended, and when: the first end of a turn among the
  // messages the observer has received since that delivery. Nothing before them belongs to it.
  const turnEnd = sessionId => {
    const from = wokenFrom.get(sessionId) ?? 0;
    return ["turn_completed", "turn_failed", "turn_cancelled"]
      .flatMap(type => eventsOf(sessionId, type))
      .filter(item => item.index >= from)
      .sort((x, y) => x.at - y.at)[0];
  };
  // When the turn that was woken last ended, if it has; with a type, only if it ended that way.
  const turnEndedAt = (sessionId, type) => {
    const end = turnEnd(sessionId);
    return end && end.type === type ? end.at : undefined;
  };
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
  // Where the observer's log stood when each session was last woken by a delivery: every
  // message from there on was sent after it.
  const wokenFrom = new Map();
  // The agents service replays a team delivery into the session; nothing else wakes it.
  const deliver = async (sessionId, text) => {
    wokenFrom.set(sessionId, observer.messages.length);
    await observer.request("rind/session/deliver", { session_id: sessionId, text });
  };
  // The moment of the first request that showed the model a text and, when given, the result
  // of one of its calls: when it was first in a position to decide what to do next.
  const promptOf = body => JSON.stringify((Array.isArray(body.messages) ? body.messages : []).filter(m => m.role === "user"));
  const firstSaw = (text, callId) => {
    const index = fixture.seenRequests.findIndex(
      body =>
        promptOf(body).includes(text) &&
        (!callId || (body.messages || []).some(m => m.role === "tool" && m.tool_call_id === callId)),
    );
    return index < 0 ? undefined : fixture.requestTimes[index];
  };
  return { fixture, observer, createSession, eventsOf, reports, shape, turnEndedAt, turnEnd, listStates, until, deliver, firstSaw };
}

test("Shared Runtime: a long wait that is interrupted is cleared with the turn, and nothing is reported after it", async t => {
  const { fixture, observer, createSession, reports, shape, turnEnd, listStates, until, deliver } = await observeLongWaits(t);
  const sessionId = await createSession();
  await deliver(sessionId, "Wait for the job. LOOP=20");
  await until(() => shape(sessionId).length === 1, "the report at the threshold");
  assert.deepEqual(shape(sessionId), [[2]]);

  // A person stops it the way the agents service does (ipc.ts): session/cancel, to the shared host.
  await observer.request("session/cancel", { session_id: sessionId });
  await until(() => shape(sessionId).length === 2, "the clearance");
  await until(() => turnEnd(sessionId) !== undefined, "the turn to end");
  // More than two hops: a report that came now would be a late one.
  await new Promise(resolve => setTimeout(resolve, 2500));

  assert.deepEqual(shape(sessionId), [[2], []], "cleared once, and never reported again");
  const end = turnEnd(sessionId);
  assert.equal(end.type, "turn_cancelled", "the turn was cancelled, and nothing else ended it");
  const apart = Math.abs(reports(sessionId)[1].at - end.at);
  assert.ok(apart < 1500, `the clearance belongs to the interruption (${apart}ms apart)`);
  assert.equal(
    fixture.requestTimes.filter(at => at > end.at).length,
    0,
    "the model was asked nothing after the interruption",
  );
  const last = listStates(sessionId).at(-1).entry;
  assert.equal(last.turn, "idle");
  assert.equal(last.longWait ?? null, null, "the session list shows nothing once the turn is over");
  assert.doesNotMatch(JSON.stringify(fixture.seenRequests), /long_wait|waited_ms|timed_out_waits|wait_timed_out/);
});

test("Shared Runtime: a line typed during a long wait releases the wait and clears nothing by itself; the label then follows what the member does about the line", async t => {
  const { fixture, observer, createSession, eventsOf, reports, shape, turnEndedAt, listStates, until, deliver, firstSaw } = await observeLongWaits(t);
  // Each of these turns is meant to run to its end.
  const ended = sessionId => turnEndedAt(sessionId, "turn_completed");
  // A 4 s hop is already past the 1.5 s threshold, and when the line lands the wait it lands
  // in has about 3 s to go and has lasted about 1 s. "Released at once" and "ran until it
  // timed out" are then far apart, and so are "the released wait counts" and "it does not".
  let ref = 0;
  const stepIn = async (sessionId, what) => {
    // The tag tells this session's requests apart in what the fixture has seen.
    const tag = `REF=${++ref}`;
    await deliver(sessionId, `Wait for the job. LOOP=20 HOP=4000 ${tag}`);
    // The report comes with the result of the first wait, and the next wait starts as soon as
    // the fixture has answered the request that follows it.
    await until(() => firstSaw(tag, "call-wait-0") !== undefined, "the model to be shown the result of its first wait");
    await until(() => shape(sessionId).length === 1, "the report at the threshold");
    await new Promise(resolve => setTimeout(resolve, 1000));
    const typedAt = Date.now();
    // The way the agents service passes a line on (adapters/rind.ts): rind/session/steer.
    await observer.request("rind/session/steer", { session_id: sessionId, input: `Step in now. STEPIN=${what}` });
    await until(() => eventsOf(sessionId, "wait_released").length === 1, "the Runtime to say the wait was released");
    // The member is first in a position to act on the line in the request that shows it.
    const line = `STEPIN=${what}`;
    await until(() => firstSaw(line) !== undefined, "the member to read the line");
    const sawAt = firstSaw(line);
    const after = sawAt - typedAt;
    assert.ok(
      after >= 0 && after < 1000,
      `the wait was released at once: the member read the line ${after}ms after it was typed, not a hop later`,
    );
    return { typedAt, sawAt, line };
  };
  const nothingLeft = sessionId => {
    const last = listStates(sessionId).at(-1).entry;
    assert.equal(last.turn, "idle");
    assert.equal(last.longWait ?? null, null, "the session list shows nothing once the turn is over");
  };

  // 1) The member reads the line and moves on to other work. The label stays through the
  //    release and goes with the other work, not with the line.
  const movesOn = await createSession();
  const a = await stepIn(movesOn, "OTHER");
  await until(() => ended(movesOn) !== undefined, "the end of the turn");
  assert.deepEqual(shape(movesOn), [[1], []]);
  assert.ok(reports(movesOn)[1].at >= a.sawAt, "nothing was cleared before the member acted on the line");
  assert.ok(ended(movesOn) - reports(movesOn)[1].at > 800, "the clearance belongs to the other work, which outlasts it");
  nothingLeft(movesOn);

  // 2) The member goes straight back to a wait. The label never leaves, and the next report
  //    is the hop after.
  const backToWait = await createSession();
  const b = await stepIn(backToWait, "WAIT");
  await until(() => ended(backToWait) !== undefined, "the end of the turn");
  assert.deepEqual(shape(backToWait), [[1], [2], []]);
  assert.ok(reports(backToWait)[1].at - b.sawAt >= 3500, "the refresh carries the next whole hop");
  const waited = reports(backToWait)[1].waits[0].waited_ms;
  assert.ok(
    waited >= 7700 && waited <= 8500,
    `two whole hops are counted and the released one is not: ${waited}ms`,
  );
  assert.ok(
    Math.abs(reports(backToWait)[2].at - ended(backToWait)) < 1500,
    "the only clearance belongs to the end of the turn",
  );
  nothingLeft(backToWait);

  // 3) The member only lists its tasks. That changes nothing, and the label goes with the end
  //    of the turn.
  const lists = await createSession();
  const c = await stepIn(lists, "LIST");
  await until(() => ended(lists) !== undefined, "the end of the turn");
  assert.deepEqual(shape(lists), [[1], []]);
  // The member was shown the list's result in the request that ended the turn: the label was
  // still up then, so the list did not clear it.
  assert.ok(
    reports(lists)[1].at >= firstSaw(c.line, "call-list"),
    "the label outlived the list: it was cleared only with the turn",
  );
  assert.ok(
    Math.abs(reports(lists)[1].at - ended(lists)) < 1500,
    "the clearance belongs to the end of the turn",
  );
  nothingLeft(lists);

  assert.doesNotMatch(JSON.stringify(fixture.seenRequests), /long_wait|waited_ms|timed_out_waits|wait_timed_out/);
});
