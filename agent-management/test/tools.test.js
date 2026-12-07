import test from "node:test";
import assert from "node:assert/strict";
import { memberInstructions, toolsFor, canDelegate } from "../dist/tools.js";
import { emptyState } from "../dist/model.js";

function leaderState() {
  const state = emptyState();
  state.agents["a1"] = { id: "a1", name: "UI", hint: "builds ui" };
  state.teams["t1"] = { id: "t1", name: "Team", leaderAgentId: "a1" };
  state.memberships["t1/a1"] = { teamId: "t1", agentId: "a1" };
  return state;
}

function memberSession(delegationId) {
  return { id: "s1", agentId: "a1", teamId: "t1", runtimeSessionId: "r1", origin: "direct", delegationId };
}

test("knife 4: delegate tool keeps member work on the visible Tasks panel", () => {
  const delegate = toolsFor("agent", { supervises: true, task: false })[0];
  assert.equal(delegate.name, "delegate");
  assert.match(delegate.description, /stay visible in the user's Tasks panel/);
  assert.match(delegate.description, /only for your own local work/);
  assert.equal(toolsFor("agent", { supervises: false, task: true })[0].name, "report");
  assert.equal(canDelegate(leaderState(), memberSession(undefined)), true, "leader can delegate");
});

test("knife 5: member replies open with a plain-language user-facing conclusion", () => {
  const state = leaderState();
  const reply = memberInstructions(state, memberSession("d1"));
  assert.match(reply, /plain-language conclusion for the user/);
  assert.match(reply, /expand internal codenames on first use/);
  assert.match(reply, /evidence and file paths/);

  const ownWork = memberInstructions(state, memberSession(undefined));
  assert.ok(!ownWork.includes("plain-language conclusion"), "guidance is scoped to delegated replies");
});
