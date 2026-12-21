import test from "node:test";
import assert from "node:assert/strict";
import { renderPanel } from "../lib/agents-panel.js";
import { detailFor, detailLines } from "../lib/agents-detail.js";
import { emptyAgentsSnapshot } from "../lib/agents-model.js";
import { stripAnsi, textWidth } from "../lib/text-width.js";

const plain = lines => lines.map(stripAnsi);
const PANEL = {
  title: "Write the launch notes for the v2 release and link every change", context: "Product › Lead · Builder",
  state: "● Working · 2m", callout: { text: "! deepseek is not configured · /login" },
  facts: [
    { label: "Runs on", value: ["deepseek / deepseek-flash · high", "folder default"] },
    { label: "Task", value: "Cover every change in the changelog and link each one to its pull request, then post a summary.", lines: 3 },
    { label: "Job", value: "" },
    { label: "Session", value: "20261008_abc" },
  ],
};

test("a panel draws title, context, state, callout and facts in that order, one blank line apart", () => {
  const lines = plain(renderPanel(PANEL, 46));
  assert.deepEqual(lines.slice(0, 7), [
    "Write the launch notes for the v2 release and",
    "link every change",
    "Product › Lead · Builder",
    "",
    "● Working · 2m",
    "",
    "! deepseek is not configured · /login",
  ]);
  const runs = lines.indexOf("Runs on  deepseek / deepseek-flash · high");
  assert.equal(lines[runs - 1], "", "facts start after one blank line");
  assert.equal(lines[runs + 1], " ".repeat(9) + "folder default", "a value's lines hang under it");
  assert.match(lines[runs + 2], /^Task {5}Cover every change/);
  assert.ok(!lines.some(line => line.startsWith("Job")), "an empty fact is left out");
  assert.ok(lines.every(line => textWidth(line) <= 46));
});

test("a long value keeps to its lines and a narrow panel puts labels above values", () => {
  const narrow = plain(renderPanel(PANEL, 28));
  const task = narrow.indexOf("Task");
  assert.ok(task > 0, "labels stack below 34 columns");
  assert.match(narrow[task + 1], /^ {2}Cover/);
  assert.match(narrow[task + 3], /…$/, "three lines at most, the last one cut");
  assert.notEqual(narrow[task + 4]?.startsWith("  "), true);
  assert.ok(narrow.every(line => textWidth(line) <= 28));
});

test("a short panel drops whole facts from the end instead of cutting one", () => {
  const lines = plain(renderPanel(PANEL, 46, 12));
  assert.ok(lines.length <= 12);
  assert.ok(lines.some(line => line.startsWith("Runs on")), "the most important fact stays");
  assert.ok(!lines.some(line => line.startsWith("Session")), "the least important goes first");
  assert.equal(lines.filter(line => line.startsWith("Task")).length, lines.some(line => line.startsWith("Task")) ? 1 : 0);
});

test("every kind of row draws inside the panel at 28 and 46 columns", () => {
  const s = emptyAgentsSnapshot();
  s.teams.push({ id: "team", name: "Product", leaderAgentId: "lead", createRoot: "/w" });
  s.agents.push({ id: "lead", name: "Lead", canonicalWorkspace: "/w/lead" });
  s.memberships.push({ teamId: "team", agentId: "lead", status: "Working", position: "Builder", responsibility: "Owns release communication and the changelog." });
  s.tasks.push({ id: "t", teamId: "team", assigneeAgentId: "lead", brief: "Ship it ".repeat(20), status: "blocked", blockedOn: { responder: "user", action: "Pick the release date" }, report: { outcome: "partial", summary: "Most of it" } });
  const view = { snapshot: s, page: { kind: "team" }, folderDefaults: { "/w/lead": { provider: "deepseek", model: "deepseek-flash", reasoning_effort: "high", model_source: "folder", effort_source: "settings", connection_ready: true } } };
  const rows = [
    { kind: "member", teamId: "team", agentId: "lead", title: "Lead", status: "Working", leader: true, sessionCount: 2 },
    { kind: "session", teamId: "team", agentId: "lead", sessionId: "r1", title: "Plan the release", status: "Needs input", time: "2m", taskId: "t" },
    { kind: "task", taskId: "t", owner: "Lead", status: "Needs input" },
    { kind: "workspace", title: "solo", workspace: "/w/solo", agentId: "solo", sessionCount: 2, working: 1 },
    { kind: "live", title: "Lead", context: "Product", note: "Task: Ship it", taskId: "t", sessionId: "r1", status: "Working", time: "5m" },
    { kind: "team", teamId: "team", title: "Product", summary: { members: 1, working: 1, needs: 1, queued: 0, delivered: 2 } },
    { kind: "service", id: "svc:runtime", title: "Shared Runtime", note: "pid 8 · up 3h", stale: true },
    { kind: "stop-all", title: "Stop all agents…", working: 1 },
  ];
  for (const row of rows) for (const width of [28, 46]) {
    const lines = detailLines(view, row, width, 18);
    assert.ok(lines.length > 1 && lines.length <= 18, row.kind + " at " + width);
    assert.ok(lines.every(line => textWidth(line) <= width), row.kind + " fits " + width);
  }
  const member = plain(detailLines(view, rows[0], 46)).join("\n");
  assert.match(member, /^Lead\nLeader · Builder\nreports to you\n\n● Working/);
  assert.match(member, /! Needs your answer · Pick the release date/, "what needs doing is the callout");
  assert.doesNotMatch(member, /Enter /, "keys are the footer's job");

  s.agents.push({ id: "be", name: "be-api", canonicalWorkspace: "/w/be" });
  s.memberships.push({ teamId: "team", agentId: "be", reportsToAgentId: "lead", status: "Idle", position: "Sub-agent | Backend/API" });
  view.folderDefaults["/w/be"] = { provider: "deepseek", model: "deepseek-flash", reasoning_effort: "high", model_source: "folder", effort_source: "folder", connection_ready: true };
  const sub = plain(detailLines(view, { kind: "member", teamId: "team", agentId: "be", title: "be-api", status: "Idle" }, 36)).join("\n");
  assert.match(sub, /^be-api\nSub-agent \| Backend\/API\nreports to Lead\n\n· Idle/);
  assert.match(sub, /Runs on {2}deepseek \/ deepseek-flash ·\n {9}high\n {9}this folder/);
  assert.doesNotMatch(sub, /high …/);
});

test("the Shared Runtime panel says why an update waits: the background tasks replacing it would end, a Runtime that cannot say what it runs, or windows and turns, or nothing but the next start", () => {
  const view = { snapshot: emptyAgentsSnapshot() };
  const panel = (held, idle = false) => detailFor(view, { kind: "service", id: "svc:runtime", title: "Shared Runtime", note: "pid 8 · up 3h · 0 running · update waiting", stale: true, held, idle });
  const two = panel({ reason: "tasks", pid: 8, busy: 0, attached: 0, tasks: 2, unknown: false });
  assert.equal(two.callout.text, "! A newer Rind is installed · the current version stays while 2 background tasks run");
  assert.deepEqual(two.text, ["Hosts every conversation and task. Starts when a conversation needs it. Once none runs, the next Rind start loads the update."]);
  assert.equal(panel({ reason: "tasks", tasks: 1, unknown: false }).callout.text, "! A newer Rind is installed · the current version stays while 1 background task runs");
  // A Runtime from before the question is kept all the same, and says so.
  const unknown = panel({ reason: "tasks", tasks: 0, unknown: true });
  assert.equal(unknown.callout.text, "! A newer Rind is installed · the current version stays because this Runtime cannot say what it runs");
  assert.deepEqual(unknown.text, ["Hosts every conversation and task. Starts when a conversation needs it. Stopping the background services loads the update."]);
  // A window or a turn, with nothing to name: what it said before.
  const plain = panel(null);
  assert.deepEqual([plain.callout.text, plain.text], ["! A newer Rind is installed · updates when every window has closed", ["Hosts every conversation and task. Starts when a conversation needs it."]]);
  // Nothing holds it at all: no window to wait for, only the next Rind start.
  const idle = panel(null, true);
  assert.deepEqual([idle.callout.text, idle.text], ["! A newer Rind is installed · updates at the next Rind start", ["Hosts every conversation and task. Starts when a conversation needs it."]]);
  for (const part of [two, unknown, plain, idle]) for (const width of [28, 46]) {
    const lines = renderPanel(part, width, 18);
    assert.ok(lines.length > 1 && lines.length <= 18 && lines.every(line => textWidth(line) <= width), "fits " + width);
  }
});

test("the Background entry says what leaving keeps and what ends by itself: agents until they are stopped, the shared Runtime 15 to 30 minutes after the last window closes", () => {
  const panel = detailFor({ snapshot: emptyAgentsSnapshot() }, { kind: "background" });
  assert.equal(panel.callout, undefined);
  assert.deepEqual(panel.text, [
    "Leaving Rind only closes windows. Agents keep working until you stop them here.",
    "The shared Runtime stops 15 to 30 minutes after the last window closes once no conversation waits on a task; a task nothing waits on, a server for instance, ends with it.",
  ]);
  // Both paragraphs fit an 18-row window whole, last word included.
  for (const width of [28, 46]) {
    const lines = plain(renderPanel(panel, width, 18));
    assert.ok(lines.length <= 18 && lines.every(line => textWidth(line) <= width), "fits " + width);
    assert.ok(lines.at(-1).trimEnd().endsWith("ends with it."), "whole at " + width + ":\n" + lines.join("\n"));
  }
});

test("task detail panel renders structured Delivery, Evidence, Files and Next with ANSI styling in unreviewed, accepted and rework states", () => {
  const s = emptyAgentsSnapshot();
  s.teams.push({ id: "team", name: "Product", leaderAgentId: "lead", createRoot: "/w" });
  s.agents.push({ id: "lead", name: "Lead", canonicalWorkspace: "/w/lead" });
  s.artifacts.push({ id: "art-1", taskId: "t1", name: "report.md", size: 2048 });
  const baseTask = {
    id: "t1", teamId: "team", assigneeAgentId: "lead", createdBy: "user",
    brief: "Deliver the one-page summary", status: "done", deliveredAt: "2026-10-06T11:00:00Z",
    report: {
      outcome: "completed",
      summary: "1) Built `report.md` with **clean** sections\n2) Verified all links",
      evidence: ["`npm test` passed", "Manual check ok"],
      artifacts: ["art-1"],
      nextAction: "Share with the team",
    },
  };
  const states = [
    { task: { ...baseTask }, row: { kind: "task", taskId: "t1", owner: "Lead", status: "Done" }, callout: /● New delivery · open it to accept or send\s+back/ },
    { task: { ...baseTask, review: { decision: "accepted", at: "2026-10-06T11:10:00Z" } }, row: { kind: "task", taskId: "t1", owner: "Lead", status: "Done" }, callout: /✓ Accepted/ },
    { task: { ...baseTask, review: { decision: "rework", at: "2026-10-06T11:10:00Z", feedback: "Add metrics" } }, row: { kind: "task", taskId: "t1", owner: "Lead", status: "Done" }, callout: /↺ Sent back for rework · Add metrics/ },
  ];
  const prevTty = process.stdout.isTTY;
  process.stdout.isTTY = true;
  try {
    for (const { task, row, callout } of states) {
      s.tasks = [task];
      const raw = detailLines({ snapshot: s }, row, 46, 28);
      const text = plain(raw).join("\n");
      if (callout) assert.match(text, callout);
      assert.match(text, /Delivery {1}Completed\n {9}1\) Built report\.md with clean/);
      assert.match(text, /Evidence {1}• npm test passed\n {9}• Manual check ok/);
      assert.match(text, /Files {4}report\.md {2}2\.0 KiB/);
      assert.match(text, /Next {5}Share with the team/);
      // Ensure SGR colors inside facts are preserved by renderPanel.
      const deliveryLine = raw.find(line => stripAnsi(line).startsWith("Delivery "));
      assert.ok(/\x1b\[[0-9;]*mCompleted/.test(deliveryLine), "Outcome keeps its SGR styling in the panel");
    }

    // Even on a short terminal (height 10), the first fact (Delivery) is clamped to fit rather than dropped.
    s.tasks = [{ ...baseTask, review: { decision: "accepted", at: "2026-10-06T11:10:00Z" } }];
    const shortLines = plain(detailLines({ snapshot: s }, { kind: "task", taskId: "t1", owner: "Lead", status: "Done" }, 46, 10)).join("\n");
    assert.match(shortLines, /✓ Accepted/);
    assert.match(shortLines, /Delivery {1}Completed/);
  } finally {
    process.stdout.isTTY = prevTty;
  }
});
