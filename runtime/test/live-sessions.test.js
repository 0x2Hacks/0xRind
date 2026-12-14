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
