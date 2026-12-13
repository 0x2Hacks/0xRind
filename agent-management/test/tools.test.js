import test from "node:test";
import assert from "node:assert/strict";
import { memberInstructions, toolsFor, canDelegate } from "../dist/tools.js";
import { claimWaitResult } from "../dist/delegation.js";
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

test("anti-early-stop: member replies must flag remaining gaps instead of claiming completion", () => {
  const state = leaderState();
  const reply = memberInstructions(state, memberSession("d1"));
  assert.match(reply, /acceptance criteria are not fully met/);
  assert.match(reply, /remaining gap instead of claiming completion/);

  const ownWork = memberInstructions(state, memberSession(undefined));
  assert.ok(!ownWork.includes("claiming completion"), "gap discipline is scoped to delegated replies");
});

function receiptState(brief) {
  const state = emptyState();
  state.agents["m1"] = { id: "m1", name: "Member", hint: "" };
  state.delegations["d1"] = {
    id: "d1", teamId: "t1", fromAgentId: "user", assigneeAgentId: "m1",
    ...(brief === undefined ? {} : { brief }),
    status: "done", reply: "All done, artifact at out/report.md", returned: false,
  };
  return state;
}

test("brief echo: receipts carry the original brief next to the reply; legacy records without a brief omit it", () => {
  const withBrief = claimWaitResult(receiptState("目标：验证增强\n验收标准：年化 20%，回撤 ≤10%"), ["d1"], { timedOut: false, released: false }, true, false);
  assert.match(withBrief.output, /^Delegated work settled:\n- Member · task d1 · brief: 目标：验证增强 验收标准：年化 20%，回撤 ≤10% · delivered: All done, artifact at out\/report\.md$/, "line breaks collapse; brief echoes before the reply");

  const longBrief = "a ".repeat(300);
  const capped = claimWaitResult(receiptState(longBrief), ["d1"], { timedOut: false, released: false }, true, false);
  assert.match(capped.output, /brief: a( a){99}\s*· delivered:/, "long brief caps at 200 characters");
  assert.ok(!capped.output.includes("a ".repeat(120)), "nothing beyond the cap leaks into the receipt");

  const legacy = claimWaitResult(receiptState(undefined), ["d1"], { timedOut: false, released: false }, true, false);
  assert.match(legacy.output, /^Delegated work settled:\n- Member · task d1 · delivered: All done, artifact at out\/report\.md$/, "legacy record without a brief degrades gracefully");
  assert.ok(!legacy.output.includes("brief:"), "no empty brief segment");

  assert.deepEqual(Object.keys(withBrief.settled[0]).sort(), ["assignee", "status", "taskId"], "structured payload still travels once, without the brief");
});

test("member gate guidance stays inside the member's own tools", () => {
  const delegate = toolsFor("agent", { supervises: true, task: true }).find(tool => tool.name === "delegate");
  assert.ok(!delegate.description.includes("snapshot.approvals"), "members have no snapshot tool to check");
  assert.match(delegate.description, /the member is created and the brief starts on its own/);
  assert.match(delegate.description, /a decline changes nothing/);
  assert.match(delegate.description, /once its work is finished — nothing changes until they approve/);
});
