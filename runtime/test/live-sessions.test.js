import test from "node:test";
import assert from "node:assert/strict";
import { createLiveSessions } from "../dist/client/live-sessions.js";
import { OBSERVE_EVENTS, isObserveEvent } from "../dist/server/protocol.js";

const SESSION = "20261203_221044_354c1744";

test("createLiveSessions follows a session nobody is viewing from lifecycle events alone", () => {
  const published = [];
  const live = createLiveSessions({
    onChange: sessions => published.push(sessions),
    now: () => Date.parse("2026-12-14T16:16:06Z"),
    schedule: fn => fn(),
  });
  const push = event => live.event({ session_id: SESSION, turn_id: "turn-1", event });

  assert.deepEqual(live.list(), []);
  assert.equal(live.turn(SESSION), "idle");

  // A team delivery wakes the session after a worker restart; no window has it
  // open, so the entry is driven purely by the lifecycle events it receives.
  push({ type: "turn_started", delivery: true });
  assert.equal(live.turn(SESSION), "running");
  push({ type: "assistant_message_completed", content: "Decision brief." });
  push({ type: "tool_result", tool_name: "bash", status: "completed" });
  assert.equal(live.turn(SESSION), "running", "content events do not move the turn state");

  push({ type: "user_question_requested", tool_call_id: "call-question-1", questions: [] });
  assert.equal(live.turn(SESSION), "question");
  push({ type: "tool_result", tool_name: "bash", status: "completed" });
  assert.equal(live.turn(SESSION), "question", "only the question's own result hands the turn back");
  push({ type: "tool_result", tool_name: "ask_user_question", status: "completed" });
  assert.equal(live.turn(SESSION), "running");
  push({ type: "turn_completed" });
  assert.equal(live.turn(SESSION), "idle");

  // One publication per state change; content events publish nothing.
  const turns = published.map(sessions => sessions.find(item => item.id === SESSION)?.turn);
  assert.deepEqual(turns, ["running", "question", "running", "idle"]);
  const [entry] = live.list();
  assert.equal(entry.id, SESSION);
  assert.equal(entry.watchers, 0);
  assert.equal(entry.turn, "idle");
});

test("every event createLiveSessions reacts to is an observer event, and content events are not", () => {
  // Mirrors the event types handled by createLiveSessions.event(). If one of
  // these is missing from OBSERVE_EVENTS, the app-server drops it for sessions
  // no window has open and the session list goes stale again.
  const reactive = [
    "turn_started",
    "turn_completed",
    "turn_failed",
    "turn_cancelled",
    "user_question_requested",
    "background_wait_changed",
    // The session nobody has open is exactly the one whose long wait has to reach the list.
    "long_wait_changed",
    "session_renamed",
    "session_settings_changed",
  ];
  for (const type of reactive) {
    assert.ok(OBSERVE_EVENTS.has(type), `OBSERVE_EVENTS is missing ${type}`);
    assert.equal(isObserveEvent({ type }), true, type);
  }
  assert.equal(isObserveEvent({ type: "tool_result", tool_name: "ask_user_question" }), true);

  const content = [
    "assistant_message_completed",
    "assistant_delta",
    "tool_requested",
    "tool_result",
    "context_built",
    "token_stats_updated",
    "queued_input_delivered",
  ];
  for (const type of content) {
    assert.equal(isObserveEvent({ type }), false, type);
  }
  assert.equal(isObserveEvent({ type: "tool_result", tool_name: "bash" }), false);
  assert.equal(isObserveEvent({ type: "tool_result" }), false);
  assert.equal(isObserveEvent(undefined), false);
  assert.equal(isObserveEvent({}), false);
});

test("createLiveSessions carries a long wait from long_wait_changed, for exactly as long as the turn is waiting", () => {
  const published = [];
  const live = createLiveSessions({
    onChange: sessions => published.push(sessions),
    now: () => Date.parse("2026-12-16T10:00:00Z"),
    schedule: fn => fn(),
  });
  const push = event => live.event({ session_id: SESSION, turn_id: "turn-1", event });
  const entry = () => live.list().find(item => item.id === SESSION);
  const waited = timedOutWaits => [{ task_id: "task_0123456789abcdef0123456789abcdef", waited_ms: timedOutWaits * 300000, timed_out_waits: timedOutWaits, command: "python3 wait_gate.py" }];

  push({ type: "turn_started" });
  // Below the threshold the Runtime sends nothing, and the entry is what it always was.
  assert.equal(Object.hasOwn(entry(), "longWait"), false);

  push({ type: "long_wait_changed", long_wait: waited(12) });
  assert.deepEqual(entry().longWait, waited(12));
  assert.equal(live.turn(SESSION), "running", "a long wait is still a running turn");
  assert.equal(entry().updatedAt, "2026-12-16T10:00:00.000Z", "it says nothing about when the conversation last did anything");

  // The same report again publishes nothing; the next hop does.
  const publications = published.length;
  push({ type: "long_wait_changed", long_wait: waited(12) });
  assert.equal(published.length, publications);
  push({ type: "long_wait_changed", long_wait: waited(13) });
  assert.equal(published.length, publications + 1);
  assert.equal(entry().longWait[0].timed_out_waits, 13);

  // An empty report clears it.
  push({ type: "long_wait_changed", long_wait: [] });
  assert.equal(entry().longWait, null);

  // The turn ending clears it even when the Runtime had no chance to report first.
  push({ type: "long_wait_changed", long_wait: waited(13) });
  push({ type: "turn_completed", background_wait: { count: 0, commands: [] } });
  assert.equal(entry().longWait, null);
  push({ type: "turn_started" });
  push({ type: "long_wait_changed", long_wait: waited(13) });
  assert.deepEqual(entry().longWait, waited(13));
  live.settle(SESSION);
  assert.equal(entry().longWait, null, "settle ends the turn, and with it the wait");

  // A turn that is cancelled or fails ends the wait the same way, and so does a reset.
  for (const [type, field] of [
    ["turn_cancelled", "reason"],
    ["turn_failed", "error"],
  ]) {
    push({ type: "turn_started" });
    push({ type: "long_wait_changed", long_wait: waited(13) });
    assert.deepEqual(entry().longWait, waited(13));
    push({ type, [field]: "stopped" });
    assert.equal(entry().longWait, null, `${type} ends the turn, and with it the wait`);
  }
  push({ type: "turn_started" });
  push({ type: "long_wait_changed", long_wait: waited(13) });
  live.reset();
  assert.equal(entry().longWait, null, "a reset leaves no turn, and so no wait");

  // A malformed report never reaches the table.
  push({ type: "turn_started" });
  push({ type: "long_wait_changed" });
  assert.equal(Object.hasOwn(entry(), "longWait") && entry().longWait !== null, false);
});
