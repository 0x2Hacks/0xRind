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

// The run the ancestry derivation would consult is gone once the asking turn
// ends, so a task-rooted request replays the card's snapshot instead.
const runOf = (f, sessionId) => Object.values(f.store.state.runs).find(r => r.sessionId === sessionId);
const settled = run => run && !["starting", "running", "unknown"].includes(run.status);

test("an approved report request keeps the delegation inside the requesting task's work tree", async t => {
  const f = await fixture(t);
  const task = await f.call("assignTask", { teamId: f.team.id, assigneeAgentId: f.leader.id, brief: "Ship the survey" });
  await eventually(() => f.starts.length === 1);
  const leader = f.runner(f.starts[0]);
  const asked = await f.call("delegate", { new: { name: "scout" }, brief: "Scout the market" }, leader);
  assert.equal(asked.approval.params.ancestry.taskId, task.id, "the card snapshots where the request came from");
  assert.ok(!asked.next.includes("snapshot.approvals"), "the member is not sent to a tool it does not have");
  f.starts[0].finish({ content: "" });
  await eventually(() => settled(runOf(f, leader.sessionId)), "the asking turn ends before the user decides");
  const done = await approve(f, asked);
  const d = f.store.state.delegations[done.taskId];
  assert.equal(d.taskId, task.id, "the approved brief joins the requesting task instead of orphaning");
  assert.equal(d.parentDelegationId, undefined);
  assert.equal(d.dispatch, true);
  await eventually(() => f.starts.some(s => s.input.task.id === done.taskId));
});

test("a request from inside delegated work replays its parent chain after approval", async t => {
  const f = await fixture(t);
  const aide = await f.member("aide");
  await f.call("setSupervisor", { teamId: f.team.id, agentId: aide.id, reportsToAgentId: f.leader.id });
  const intern = await f.member("intern");
  await f.call("setSupervisor", { teamId: f.team.id, agentId: intern.id, reportsToAgentId: aide.id });
  const task = await f.call("assignTask", { teamId: f.team.id, assigneeAgentId: f.leader.id, brief: "Cover the beat" });
  await eventually(() => f.starts.length === 1);
  const leader = f.runner(f.starts[0]);
  const sub = await f.call("delegate", { to: aide.id, brief: "Dig the archive" }, leader);
  await eventually(() => f.starts.some(s => s.input.task.id === sub.taskId));
  const aideActor = f.runner(f.starts.find(s => s.input.task.id === sub.taskId));
  const asked = await f.call("delegate", { new: { name: "scout" }, brief: "Scout" }, aideActor);
  assert.equal(asked.approval.params.ancestry.taskId, task.id);
  assert.equal(asked.approval.params.ancestry.parentDelegationId, sub.taskId);
  const done = await approve(f, asked);
  const d = f.store.state.delegations[done.taskId];
  assert.equal(d.taskId, task.id, "the grandchild brief stays under the requesting task");
  assert.equal(d.parentDelegationId, sub.taskId, "the approved brief extends the delegation it was asked from");
});

test("a task cancelled while the card waited leaves nothing for the approval to hang onto", async t => {
  const f = await fixture(t);
  const task = await f.call("assignTask", { teamId: f.team.id, assigneeAgentId: f.leader.id, brief: "Ship the survey" });
  await eventually(() => f.starts.length === 1);
  const leader = f.runner(f.starts[0]);
  const asked = await f.call("delegate", { new: { name: "scout" }, brief: "Scout" }, leader);
  f.starts[0].finish({ content: "" });
  await eventually(() => settled(runOf(f, leader.sessionId)));
  await f.call("cancelTask", { taskId: task.id });
  const done = await approve(f, asked);
  const d = f.store.state.delegations[done.taskId];
  assert.equal(d.taskId, undefined, "the cancelled task adopts nothing");
  assert.equal(d.parentDelegationId, undefined);
  assert.equal(d.originSessionId, leader.sessionId, "the brief still runs for the conversation that asked");
  assert.equal(d.dispatch, true);
});

test("an illegitimate retire request never reaches the Inbox", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const pending = () => Object.values(f.store.state.approvals).length;
  await assert.rejects(f.call("delegate", { retire: "ghost" }, leader), { code: "FORBIDDEN" });
  const outsider = await f.member("outsider");
  await assert.rejects(f.call("delegate", { retire: outsider.id }, leader), { code: "FORBIDDEN" });
  assert.equal(pending(), 0, "no card for a member the leader did not add");
  const added = await approve(f, await f.call("delegate", { new: { name: "temp" }, brief: "Temp work" }, leader));
  await eventually(() => f.starts.some(s => s.input.task.id === added.taskId));
  await assert.rejects(f.call("delegate", { retire: "temp" }, leader), { code: "MEMBER_BUSY" }, "still busy while its brief runs");
  assert.equal(pending(), 0);
  f.starts.find(s => s.input.task.id === added.taskId).finish({ content: "done" });
  await eventually(() => f.store.state.delegations[added.taskId].status === "done");
  const leaf = await f.member("leaf");
  await f.call("setSupervisor", { teamId: f.team.id, agentId: leaf.id, reportsToAgentId: added.agentId });
  await assert.rejects(f.call("delegate", { retire: "temp" }, leader), { code: "HAS_REPORTS" });
  assert.equal(pending(), 0);
});

test("repeating a member gate returns the same pending card instead of stacking the Inbox", async t => {
  const f = await fixture(t);
  const leader = await conversation(f);
  const first = await f.call("delegate", { new: { name: "scout" }, brief: "Scout the market" }, leader);
  const again = await f.call("delegate", { new: { name: "scout" }, brief: "Scout it differently" }, leader);
  assert.equal(again.approval.id, first.approval.id, "the same folder asks for the same decision once");
  assert.equal(Object.values(f.store.state.approvals).length, 1);
  const other = await f.call("delegate", { new: { name: "scribe" }, brief: "Scribe" }, leader);
  assert.notEqual(other.approval.id, first.approval.id, "a different folder gets its own card");
  assert.equal(Object.values(f.store.state.approvals).length, 2);
  const added = await approve(f, other);
  await eventually(() => f.starts.some(s => s.input.task.id === added.taskId));
  f.starts.find(s => s.input.task.id === added.taskId).finish({ content: "done" });
  await eventually(() => f.store.state.delegations[added.taskId].status === "done");
  const retire1 = await f.call("delegate", { retire: "scribe" }, leader);
  const retire2 = await f.call("delegate", { retire: added.agentId }, leader);
  assert.equal(retire2.approval.id, retire1.approval.id, "retiring the same member twice asks once");
  assert.equal(Object.values(f.store.state.approvals).length, 2, "the scout card and the retire card");
  await approve(f, retire1);
  assert.equal(f.store.state.memberships[f.team.id + "/" + added.agentId], undefined);
});
