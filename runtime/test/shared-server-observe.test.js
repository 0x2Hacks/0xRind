import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startSharedServer } from "../dist/client/shared-server.js";
import { configureFixtureHome, startQuestionFixtureProvider } from "./helpers/fixture-provider.mjs";

const REQUEST_TIMEOUT_MS = 60_000;

// A client of the shared Runtime's socket: newline-delimited JSON, every
// request carrying the host token. Resolves with the first matching message,
// whether it arrived earlier or comes later.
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

const sessionState = (message, sessionId) =>
  message?.event?.kind === "runtime" &&
  message.event.type === "sessions_changed" &&
  (message.event.sessions || []).find(item => item.id === sessionId);

test("Shared Runtime: a delivered turn in a session no window has open is visible to observers and keeps the host busy", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-shr-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  await mkdir(rindHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const prevHome = process.env.RIND_HOME;
  process.env.RIND_HOME = rindHome;
  const fixture = await startQuestionFixtureProvider({ questionAtRequest: 2 });
  await configureFixtureHome(rindHome, fixture.baseUrl);
  let server = await startSharedServer({ rindHome });

  t.after(async () => {
    // Best-effort per step: a failing teardown must still remove the temp home.
    await server.close().catch(() => {});
    await fixture.close().catch(() => {});
    if (prevHome === undefined) delete process.env.RIND_HOME;
    else process.env.RIND_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  // Before the restart: a window creates the session and gives it a history
  // (request 1 is answered with plain text).
  let token = (await readFile(server.paths.token, "utf8")).trim();
  const window = await connectPeer(server.paths.endpoint, token);
  t.after(() => window.close());
  await window.request("initialize", {});
  const created = await window.request("session/create", { workspace_root: workspace });
  const sessionId = created.session_id;
  await window.request("session/prompt", { session_id: sessionId, input: "Turn one" });
  window.close();

  // The worker restarts (a deploy). The new worker has no subscriptions, and the
  // agents service — an observer — replays the pending team delivery into the
  // session. Nothing has opened it.
  await server.close();
  server = await startSharedServer({ rindHome });
  token = (await readFile(server.paths.token, "utf8")).trim();
  const observer = await connectPeer(server.paths.endpoint, token);
  t.after(() => observer.close());
  await observer.request("runtime/observe", {});
  await observer.request("rind/session/deliver", {
    session_id: sessionId,
    text: "The Port report is in; pick the pilot scope.",
  });

  // The question reaches the observer, and the session list says it needs input.
  const asked = await observer.wait(
    m => m.event?.event?.type === "user_question_requested" && m.event.session_id === sessionId,
  );
  assert.equal(asked.event.event.tool_call_id, "call-question-1");
  assert.deepEqual(
    asked.event.event.questions.map(q => q.question),
    ["Which scope should the pilot use?"],
  );
  const awaiting = await observer.wait(m => sessionState(m, sessionId)?.turn === "question");
  const entry = sessionState(awaiting, sessionId);
  assert.equal(entry.watchers, 0);
  assert.equal(entry.background, null);
  const listed = await observer.request("runtime/sessions");
  assert.equal(listed.sessions.find(item => item.id === sessionId)?.turn, "question");
  // Observers get lifecycle events only; the brief and the tool traffic stay with windows.
  assert.equal(
    observer.messages.some(
      m => m.event?.event?.type === "assistant_message_completed" && m.event.session_id === sessionId,
    ),
    false,
  );

  // With only an observer attached, the host must not consider itself idle while
  // that turn waits on the user: an if-idle shutdown is refused.
  assert.deepEqual(await observer.request("runtime/shutdown", { if_idle: true }), {
    stopped: false,
    busy: 1,
  });

  // Answering lets the turn finish; the session goes idle and the same shutdown
  // request now goes through.
  await observer.request("rind/user-question/respond", {
    session_id: sessionId,
    tool_call_id: "call-question-1",
    answers: [["Narrow"]],
  });
  await observer.wait(m => m.event?.event?.type === "turn_completed" && m.event.session_id === sessionId);
  await observer.wait(m => sessionState(m, sessionId)?.turn === "idle");
  assert.deepEqual(await observer.request("runtime/shutdown", { if_idle: true }), {
    stopped: true,
  });
});
