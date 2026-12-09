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

test("a thunk that throws synchronously is handled the same as a rejection", async () => {
  let calls = 0;
  const value = await retryTransientRead(() => { if (++calls === 1) throw dropped(); return "sync"; }, { delayMs: 10 });
  assert.equal(value, "sync");
  assert.equal(calls, 2);
  let plain = 0;
  await assert.rejects(retryTransientRead(() => { plain++; throw new Error("plain"); }, { delayMs: 10 }), /plain/);
  assert.equal(plain, 1);
});

test("a scary message without the drop code is not treated as a drop", async () => {
  let calls = 0;
  const uncoded = new Error("Runtime connection lost; execution outcome is unconfirmed.");
  await assert.rejects(retryTransientRead(async () => { calls++; throw uncoded; }, { delayMs: 10 }), () => true);
  assert.equal(calls, 1, "the retry keys on the code alone, not the wording");
});

test("if the retry attempt fails differently, that failure is what surfaces", async () => {
  let calls = 0;
  const gone = Object.assign(new Error("Management service is disconnected."), { code: "SERVICE_DISCONNECTED" });
  const error = await retryTransientRead(async () => {
    if (++calls === 1) throw dropped();
    throw gone;
  }, { delayMs: 10 }).catch(error => error);
  assert.equal(error.code, "SERVICE_DISCONNECTED");
  assert.equal(
    describeLoadError("Could not load Manager conversations", error),
    "Could not load Manager conversations: Management service is disconnected.",
  );
});

test("rejections that are not Errors never trigger a retry and never crash the wording", async () => {
  for (const reason of [undefined, null, 42, "boom"]) {
    let calls = 0;
    await assert.rejects(retryTransientRead(async () => { calls++; throw reason; }, { delayMs: 10 }), value => value === reason);
    assert.equal(calls, 1);
  }
  assert.equal(describeLoadError("Could not load conversations", undefined), "Could not load conversations: unknown error");
  assert.equal(describeLoadError("Could not load conversations", null), "Could not load conversations: unknown error");
  assert.equal(describeLoadError("Could not load conversations", "boom"), "Could not load conversations: boom");
  assert.equal(describeLoadError("Could not load conversations", 42), "Could not load conversations: 42");
});

test("the wait happens only before a retry, never for other failures", async () => {
  let calls = 0;
  const started = Date.now();
  await retryTransientRead(async () => { if (++calls === 1) throw dropped(); return "ok"; }, { delayMs: 60 });
  assert.ok(Date.now() - started >= 50, "the retry honors the delay");
  const before = Date.now();
  await assert.rejects(retryTransientRead(async () => { throw Object.assign(new Error("x"), { code: "FORBIDDEN" }); }, { delayMs: 60 }), /x/);
  assert.ok(Date.now() - before < 50, "no delay is paid for failures that are never retried");
});

test("a page closed while waiting gets the original drop back, not a doomed second request", async () => {
  let calls = 0, shut = false;
  setTimeout(() => { shut = true; }, 5);
  await assert.rejects(
    retryTransientRead(async () => { calls++; throw dropped(); }, { closed: () => shut, delayMs: 40 }),
    error => error.code === "EXECUTION_UNCONFIRMED",
  );
  assert.equal(calls, 1, "the second attempt is skipped once the page is gone");
});

test("parallel loads retry independently of one another", async () => {
  const first = { n: 0, tag: "A" }, second = { n: 0, tag: "B" };
  const load = box => async () => { if (++box.n === 1) throw dropped(); return box.tag; };
  const [a, b] = await Promise.all([
    retryTransientRead(load(first), { delayMs: 10 }),
    retryTransientRead(load(second), { delayMs: 10 }),
  ]);
  assert.deepEqual([a, b], ["A", "B"]);
  assert.deepEqual([first.n, second.n], [2, 2]);
});

test("a successful undefined resolution passes through untouched", async () => {
  let calls = 0;
  const value = await retryTransientRead(async () => { calls++; }, { delayMs: 10 });
  assert.equal(value, undefined);
  assert.equal(calls, 1);
});
