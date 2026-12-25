import test from "node:test";
import assert from "node:assert/strict";
import { turnOutcomeOf } from "../dist/ipc.js";

// A member catching up with a session hears what its turn came to from one look at the session:
// what runs now, if anything; else what the last turn on record says. A Runtime that stopped
// outright cannot end the turns it ran: those stay "running" on disk until the next Runtime to
// open the session marks them "interrupted". Either way nothing runs them any more, and they
// never reached an end of their own: that is a failure to look at, not a turn still going.
const look = (live, state) => ({ live_turn: live ? { status: live } : null, turn_state: state ? { status: state } : null });

test("a turn nothing runs any more that never reached an end of its own counts as failed", () => {
  assert.equal(turnOutcomeOf(look(null, "running"), false), "failed", "left \"running\" by a Runtime that stopped");
  assert.equal(turnOutcomeOf(look(null, "interrupted"), false), "failed", "marked as cut short by the next Runtime");
  assert.equal(turnOutcomeOf(look(null, null), false), "failed", "no turn on record");
});

test("a turn that runs now, or reached its own end, is reported as it is", () => {
  assert.equal(turnOutcomeOf(look("running", "completed"), true), "running", "what runs now says more than the record");
  for (const status of ["completed", "failed", "cancelled"]) {
    assert.equal(turnOutcomeOf(look(null, status), false), status);
  }
  // Background work keeps a session busy without changing what its last turn came to.
  assert.equal(turnOutcomeOf(look(null, "completed"), true), "completed");
  assert.equal(turnOutcomeOf(look(null, null), true), undefined, "nothing to say is said as nothing, not as a failure");
});
