// Member staffing runs through the user's approval Inbox.
import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fixture, eventually, approve } from "./fixture.js";

const git = promisify(execFile);
const commit = (cwd, message) => git("git", ["-c", "user.email=fixture@localhost", "-c", "user.name=Fixture", "commit", "-qam", message], { cwd });

const conversation = async (f, agentId = f.leader.id) =>
  ({ kind: "agent", sessionId: (await f.call("attachSession", { agentId, teamId: f.team.id, runtimeSessionId: "chat-" + agentId })).id });
const named = (f, name) => Object.values(f.store.state.agents).filter(a => a.name === name);

test("a leader's new direct report waits for the user's approval; approving builds exactly what the card showed", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const asked = await f.call("delegate", { new: { name: "scout", responsibility: "Scouting" }, brief: "Scout the market" }, leader);
  assert.ok(asked.approval, "the call returns the pending approval");
  assert.match(asked.approval.title, /Add member scout/);
  assert.equal(asked.approval.params.brief, "Scout the market");
  assert.match(asked.approval.params.target, /scout$/);
  await assert.rejects(lstat(asked.approval.params.target), { code: "ENOENT" }, "nothing is created before the approval");
  assert.equal(named(f, "scout").length, 0, "no agent record yet");

  const done = await approve(f, asked);
  assert.equal(done.assignee, "scout");
  assert.ok((await stat(done.workspace)).isDirectory(), "the folder lands at the promised path");
  assert.equal((await f.call("snapshot")).memberships.find(m => m.agentId === done.agentId).reportsToAgentId, f.leader.id, "the requesting lead supervises the new member");
  await eventually(() => f.starts.some(s => s.input.task.id === done.taskId), "the approved brief starts");
});

test("a declined request leaves no member, folder or card behind", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const asked = await f.call("delegate", { new: { name: "helper" }, brief: "Help" }, leader);
  assert.deepEqual(await f.call("resolveApproval", { approvalId: asked.approval.id, approve: false }), { declined: true });
  assert.equal(named(f, "helper").length, 0);
  await assert.rejects(lstat(asked.approval.params.target), { code: "ENOENT" });
  assert.equal(Object.values(f.store.state.approvals).length, 0);
});

test("an approval whose folder got taken meanwhile expires instead of drifting elsewhere", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const asked = await f.call("delegate", { new: { name: "probe" }, brief: "Probe" }, leader);
  await mkdir(asked.approval.params.target, { recursive: true });
  assert.deepEqual(await f.call("resolveApproval", { approvalId: asked.approval.id, approve: true }), { expired: true });
  assert.equal(named(f, "probe").length, 0, "nothing is built onto a taken folder");
});

test("a pending card disappears with the conversation that asked for it", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const asked = await f.call("delegate", { new: { name: "late" }, brief: "Late work" }, leader);
  await f.call("forgetSession", { sessionId: leader.sessionId });
  assert.equal(Object.values(f.store.state.approvals).length, 0, "the card expires with its requester");
  assert.equal(named(f, "late").length, 0);
});

test("retiring a direct report waits for the user's approval too", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const added = await approve(f, await f.call("delegate", { new: { name: "temp" }, brief: "Temp work" }, leader));
  await eventually(() => f.starts.some(s => s.input.task.id === added.taskId));
  f.starts.find(s => s.input.task.id === added.taskId).finish({ content: "done" });
  await eventually(() => f.store.state.delegations[added.taskId].status === "done");

  const asked = await f.call("delegate", { retire: "temp" }, leader);
  assert.match(asked.approval.title, /Retire member temp/);
  assert.equal(f.store.state.memberships[f.team.id + "/" + added.agentId] !== undefined, true, "nothing retires before the approval");
  assert.deepEqual(await approve(f, asked), { retired: added.agentId, kept: added.workspace }, "the folder stays on disk");
  assert.equal(f.store.state.memberships[f.team.id + "/" + added.agentId], undefined);
  assert.ok((await stat(added.workspace)).isDirectory());
});

test("the user's own staffing never waits for a card", async t => {
  const f = await fixture(t);
  await f.member("direct");
  assert.equal(Object.values(f.store.state.approvals).length, 0);
  assert.equal(named(f, "direct").length, 1);
});

test("two new-member requests in one turn queue as two independent cards, both buildable", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const [first, second] = await Promise.all([
    f.call("delegate", { new: { name: "alpha" }, brief: "Alpha work" }, leader),
    f.call("delegate", { new: { name: "beta" }, brief: "Beta work" }, leader),
  ]);
  assert.notEqual(first.approval.id, second.approval.id, "each request gets its own card");
  const doneAlpha = await approve(f, first);
  const doneBeta = await approve(f, second);
  assert.equal(named(f, "alpha").length, 1);
  assert.equal(named(f, "beta").length, 1);
  assert.notEqual(doneAlpha.agentId, doneBeta.agentId);
});

test("the gates cannot be bypassed: no self-approval, no card from a non-supervisor, no double approve", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const asked = await f.call("delegate", { new: { name: "inside" }, brief: "In" }, leader);

  // Only the user decides: the requesting lead cannot approve its own card.
  await assert.rejects(f.call("resolveApproval", { approvalId: asked.approval.id, approve: true }, leader), { code: "FORBIDDEN" });
  // A plain member without reports cannot even raise the request; no card appears.
  const plain = await f.member("plain");
  await assert.rejects(f.call("delegate", { new: { name: "sneaky" }, brief: "Sneak" }, await conversation(f, plain.id)), { code: "FORBIDDEN" });
  assert.equal(named(f, "sneaky").length, 0);
  assert.equal(Object.values(f.store.state.approvals).length, 1, "only the leader's card exists");
  // And the member channel into staffing stays sealed: agents cannot call addMember at all.
  await assert.rejects(f.call("addMember", { teamId: f.team.id, agentId: plain.id }, leader), { code: "FORBIDDEN" });

  assert.ok(await approve(f, asked));
  await assert.rejects(f.call("resolveApproval", { approvalId: asked.approval.id, approve: true }), { code: "NOT_FOUND" }, "a card is decided once");
});

test("an approval whose authority moved on expires instead of sticking", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const asked = await f.call("delegate", { new: { name: "scout" }, brief: "Scout" }, leader);
  const rival = await f.member("rival");
  await f.call("setLeader", { teamId: f.team.id, agentId: rival.id });
  assert.deepEqual(await f.call("resolveApproval", { approvalId: asked.approval.id, approve: true }), { expired: true });
  assert.equal(named(f, "scout").length, 0, "no side effects on the dead approval");
  await assert.rejects(f.call("delegate", { new: { name: "scout" }, brief: "Scout" }, leader), { code: "FORBIDDEN" }, "the former lead learns on its very next request");
});

test("a broken git ref fails the request instead of becoming a dead card", async t => {
  const f = await fixture(t);
  const cwd = f.leader.canonicalWorkspace;
  await git("git", ["init", "-q"], { cwd });
  await writeFile(cwd + "/README.md", "source\n");
  await git("git", ["add", "README.md"], { cwd });
  await commit(cwd, "fixture");
  const leader = await conversation(f);
  await assert.rejects(f.call("delegate", { new: { name: "wt", branch: "bad..name" }, brief: "W" }, leader));
  await assert.rejects(f.call("delegate", { new: { name: "wt", branch: "-x" }, brief: "W" }, leader), { code: "INVALID_REF" });
  assert.equal(Object.values(f.store.state.approvals).length, 0, "no card is raised for a broken ref");
  const done = await approve(f, await f.call("delegate", { new: { name: "wt", branch: "feature/wt" }, brief: "W" }, leader));
  assert.match(done.workspace, /wt$/);
});
