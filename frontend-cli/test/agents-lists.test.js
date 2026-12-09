import assert from "node:assert/strict";
import test from "node:test";
import { retryTransientRead, describeLoadError } from "../lib/agents-lists.js";

// The exact error the management service forwards when the Runtime
// connection drops under an in-flight read (see shared-runtime.ts).
const dropped = () => Object.assign(new Error("Runtime connection lost; execution outcome is unconfirmed."), { code: "EXECUTION_UNCONFIRMED" });

test("a transient read retries once and succeeds without surfacing an error", async () => {
  let calls = 0;
  const value = await retryTransientRead(async () => {
    if (++calls === 1) throw dropped();
    return "sessions";
  }, { delayMs: 1 });
  assert.equal(value, "sessions");
  assert.equal(calls, 2);
});

test("a transient read is retried only once, and a second failure is the caller's error", async () => {
  let calls = 0;
  await assert.rejects(
    retryTransientRead(async () => { calls++; throw dropped(); }, { delayMs: 1 }),
    error => error.code === "EXECUTION_UNCONFIRMED",
  );
  assert.equal(calls, 2);
});

test("failures other than a dropped Runtime connection are never retried", async () => {
  let calls = 0;
  const forbidden = Object.assign(new Error("Private session history is available only to the user."), { code: "FORBIDDEN" });
  await assert.rejects(retryTransientRead(async () => { calls++; throw forbidden; }, { delayMs: 1 }), /only to the user/);
  assert.equal(calls, 1);
});

test("a closed page or a management connection that is itself down skips the retry", async () => {
  let calls = 0;
  await assert.rejects(
    retryTransientRead(async () => { calls++; throw dropped(); }, { closed: () => true, delayMs: 1 }),
    { code: "EXECUTION_UNCONFIRMED" },
  );
  await assert.rejects(
    retryTransientRead(async () => { calls++; throw dropped(); }, { connected: () => false, delayMs: 1 }),
    { code: "EXECUTION_UNCONFIRMED" },
  );
  assert.equal(calls, 2);
});

test("a dropped connection is described as such with a way out; other errors keep their reason", () => {
  assert.equal(
    describeLoadError("Could not load Manager conversations", dropped()),
    "Could not load Manager conversations; the Runtime connection dropped. Press r to refresh.",
  );
  assert.equal(
    describeLoadError("Could not load conversations", Object.assign(new Error("Team not found."), { code: "NOT_FOUND" })),
    "Could not load conversations: Team not found.",
  );
  assert.equal(
    describeLoadError("Could not load conversations", new Error("something broke")),
    "Could not load conversations: something broke",
  );
});
