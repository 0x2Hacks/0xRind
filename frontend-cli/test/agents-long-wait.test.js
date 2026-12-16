// A member held in a wait loop is shown as Waiting, once the shared Runtime reports it:
// ◔ in place of ● on the team page and the Background page, and nowhere else. Its status
// stays Working, the Inbox and the top bar never mention it, and the team's ● leaves it out.
import test from "node:test";
import assert from "node:assert/strict";
import { renderAgents } from "../lib/agents-view.js";
import { emptyAgentsSnapshot, sidebarRows, organizationRows, teamSessions, teamSummary, teamStatus, inboxRows, inboxItems, backgroundRows, memberSessionRows, longWaitOf, waitLabel, STATUS_FILTERS } from "../lib/agents-model.js";
import { detailLines } from "../lib/agents-detail.js";
import { helpGroups } from "../lib/agents-keys.js";
import { stripAnsi, textWidth } from "../lib/text-width.js";
import { createLineEditor } from "../lib/line-editor.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const AT = "2026-12-16T11:58:00Z";
const wait = (minutes, timedOutWaits, command = "python3 wait_gate.py") => ({ task_id: "task_0123456789abcdef0123456789abcdef", waited_ms: minutes * 60000, timed_out_waits: timedOutWaits, command });

// Product: Lead really works; API works on one task; DB works on one task and holds a second
// conversation; Web is idle. Nothing is waiting yet.
function fixture() {
  const snapshot = emptyAgentsSnapshot();
  snapshot.teams.push({ id: "team", name: "Product", leaderAgentId: "lead", createRoot: "/w" });
  const member = (id, name, status, reportsToAgentId) => {
    snapshot.agents.push({ id, name, canonicalWorkspace: "/w/" + id });
    snapshot.memberships.push({ teamId: "team", agentId: id, status, ...(reportsToAgentId ? { reportsToAgentId } : {}) });
  };
  member("lead", "Lead", "Working");
  member("api", "API", "Working", "lead");
  member("db", "DB", "Working", "lead");
  member("web", "Web", "Idle", "lead");
  snapshot.tasks.push(
    { id: "t-api", teamId: "team", assigneeAgentId: "api", brief: "Watch the canary", status: "running" },
    { id: "t-db", teamId: "team", assigneeAgentId: "db", brief: "Migrate the schema", status: "running" },
  );
  snapshot.sessions.push(
    { id: "s-lead", agentId: "lead", teamId: "team", runtimeSessionId: "r-lead", status: "Working", lastActivity: AT },
    { id: "s-api", agentId: "api", teamId: "team", runtimeSessionId: "r-api", status: "Working", lastActivity: AT, taskId: "t-api" },
    { id: "s-db-1", agentId: "db", teamId: "team", runtimeSessionId: "r-db-1", status: "Working", lastActivity: AT, taskId: "t-db" },
    { id: "s-db-2", agentId: "db", teamId: "team", runtimeSessionId: "r-db-2", status: "Working", lastActivity: AT },
  );
  const live = (id, workspace) => ({ id, workspace, turn: "running", background: null, startedAt: "2026-12-16T10:00:00Z", updatedAt: AT, watchers: 0 });
  snapshot.live = [live("r-lead", "/w/lead"), live("r-api", "/w/api"), live("r-db-1", "/w/db"), live("r-db-2", "/w/db")];
  const history = [{ runtimeSessionId: "r-api", agentId: "api", teamId: "team", title: "Canary watch", updatedAt: AT }];
  return snapshot;
}
// The Runtime's report, an hour into API's wait and a little more into DB's first conversation.
const cross = snapshot => {
  snapshot.live.find(item => item.id === "r-api").longWait = [wait(63, 13)];
  snapshot.live.find(item => item.id === "r-db-1").longWait = [wait(70, 14)];
};
const sessionsOf = snapshot => teamSessions(snapshot, "team", [{ runtimeSessionId: "r-api", agentId: "api", teamId: "team", title: "Canary watch", updatedAt: AT }]);
const orgOf = snapshot => organizationRows(snapshot, "team", sessionsOf(snapshot), { now: NOW });
const viewOf = (snapshot, page, entries) => ({ snapshot, sidebar: sidebarRows(snapshot), navId: page.kind === "team" ? "team" : page.kind, focus: "main", page,
  pageKey: page.kind === "team" ? "team:team:org" : page.kind, entries, selectedId: entries[0]?.id, scroll: {}, query: "", filter: "All", searchEditor: createLineEditor(), connection: "connected" });
const text = lines => stripAnsi(lines.join("\n"));
const bounded = (lines, width, rows) => {
  assert.ok(lines.length <= rows - 1, "frame leaves the last row free");
  for (const line of lines) assert.ok(textWidth(line) <= width, "line fits " + width + ": " + stripAnsi(line));
};

test("below the threshold nothing changes: no row grows a long wait, and a cleared report leaves every row what it was", () => {
  const before = fixture();
  const rows = snapshot => JSON.stringify({
    sessions: sessionsOf(snapshot), org: orgOf(snapshot), member: memberSessionRows(sessionsOf(snapshot), "api", { now: NOW }),
    background: backgroundRows(snapshot, null, { now: NOW }), sidebar: sidebarRows(snapshot), inbox: inboxRows(snapshot), summary: teamSummary(snapshot, "team"),
  });
  assert.equal(rows(before), rows(fixture()));
  for (const snapshot of sessionsOf(before)) assert.equal(Object.hasOwn(snapshot, "longWait"), false);
  // What the Runtime sends after a wait clears: the field is there and empty.
  const cleared = fixture();
  cross(cleared);
  for (const item of cleared.live) item.longWait = null;
  assert.equal(rows(cleared), rows(before));
  const absent = fixture();
  cross(absent);
  for (const item of absent.live) delete item.longWait;
  assert.equal(rows(absent), rows(before));
});

test("crossing the threshold marks the waiting conversation, its member and its Background row, and changes no status or order", () => {
  const before = fixture();
  const after = fixture();
  cross(after);
  const shape = rows => rows.map(row => [row.id, row.status]);
  assert.deepEqual(shape(orgOf(after)), shape(orgOf(before)), "statuses and their order are what they were");
  assert.deepEqual(backgroundRows(after, null, { now: NOW }).map(row => [row.id, row.status]), backgroundRows(before, null, { now: NOW }).map(row => [row.id, row.status]));
  assert.equal(STATUS_FILTERS.includes("Waiting"), false);
  // Under the Working filter the waiting rows are still there, as Working.
  assert.deepEqual(organizationRows(after, "team", sessionsOf(after), { filter: "Working", now: NOW }).map(row => row.id), organizationRows(before, "team", sessionsOf(before), { filter: "Working", now: NOW }).map(row => row.id));

  const sessions = sessionsOf(after);
  assert.deepEqual(sessions.find(s => s.id === "r-api").longWait, wait(63, 13));
  assert.deepEqual(sessions.find(s => s.id === "r-db-1").longWait, wait(70, 14));
  for (const id of ["r-lead", "r-db-2"]) assert.equal(Object.hasOwn(sessions.find(s => s.id === id), "longWait"), false);

  const rows = orgOf(after);
  assert.deepEqual(rows.find(row => row.id === "m:api").longWait, wait(63, 13), "the member row carries its conversation's wait");
  assert.deepEqual(rows.find(row => row.id === "s:r-api").longWait, wait(63, 13));
  // DB really works in a second conversation, so it is not "only waiting"; its row still shows its longest wait.
  assert.deepEqual(rows.find(row => row.id === "m:db").longWait, wait(70, 14));
  for (const id of ["m:lead", "m:web", "s:r-lead", "s:r-db-2"]) assert.equal(Object.hasOwn(rows.find(row => row.id === id), "longWait"), false);
  assert.deepEqual(rows.find(row => row.id === "s:r-db-2").status, "Working");
  assert.deepEqual(memberSessionRows(sessions, "api", { now: NOW }).find(row => row.id === "s:r-api").longWait, wait(63, 13));
  // A folded branch keeps the marker on the member row.
  assert.deepEqual(organizationRows(after, "team", sessions, { collapsed: new Set(["api"]), now: NOW }).find(row => row.id === "m:api").longWait, wait(63, 13));

  const background = backgroundRows(after, null, { now: NOW });
  assert.deepEqual(background.find(row => row.id === "live:r-api").longWait, wait(63, 13));
  assert.deepEqual(background.find(row => row.id === "live:r-db-1").longWait, wait(70, 14));
  for (const id of ["live:r-lead", "live:r-db-2"]) assert.equal(Object.hasOwn(background.find(row => row.id === id), "longWait"), false);
});

test("the team's ● leaves out a member that is only waiting, and nothing else about the team row changes", () => {
  const before = fixture();
  assert.deepEqual(teamSummary(before, "team"), { members: 4, working: 3, waiting: 0, needs: 0, queued: 0, delivered: 0 });
  const after = fixture();
  cross(after);
  assert.deepEqual(teamSummary(after, "team"), { members: 4, working: 2, waiting: 1, needs: 0, queued: 0, delivered: 0 });
  const [teamBefore] = sidebarRows(before).filter(row => row.kind === "team");
  const [teamAfter] = sidebarRows(after).filter(row => row.kind === "team");
  assert.equal(teamBefore.summary.working, 3);
  assert.equal(teamAfter.summary.working, 2);
  assert.equal(teamAfter.status, teamBefore.status, "the team's own status glyph is unchanged");
  assert.equal(teamAfter.status, teamStatus(after, "team"));
  assert.deepEqual({ ...teamAfter, summary: { ...teamAfter.summary, working: 3, waiting: 0 } }, teamBefore);

  // A run starting in another of the member's conversations is work: the member counts as working.
  const starting = fixture();
  cross(starting);
  starting.sessions.push({ id: "s-api-2", agentId: "api", teamId: "team", runtimeSessionId: "r-api-2", status: "Working" });
  starting.runs.push({ id: "run-2", sessionId: "s-api-2", status: "starting" });
  assert.equal(teamSummary(starting, "team").working, 3);
  // The run behind the waiting conversation itself is not other work.
  const ownRun = fixture();
  cross(ownRun);
  ownRun.runs.push({ id: "run-1", sessionId: "s-api", taskId: "t-api", status: "running" });
  assert.equal(teamSummary(ownRun, "team").working, 2);
  // A member that needs you is never "only waiting", whatever its conversations wait on.
  const asked = fixture();
  cross(asked);
  asked.memberships.find(m => m.agentId === "api").status = "Needs input";
  assert.equal(teamSummary(asked, "team").working, 2);
  assert.equal(Object.hasOwn(orgOf(asked).find(row => row.id === "m:api"), "longWait"), false);
});

test("a long wait is shown only for a Working conversation whose turn is running", () => {
  // The turn ended and the report has not been withdrawn yet.
  const idle = fixture();
  cross(idle);
  idle.live.find(item => item.id === "r-api").turn = "idle";
  assert.equal(longWaitOf(idle, "r-api"), null);
  assert.equal(Object.hasOwn(sessionsOf(idle).find(s => s.id === "r-api"), "longWait"), false);
  // A registered status that outranks Working wins, as it always did.
  const asked = fixture();
  cross(asked);
  asked.live.find(item => item.id === "r-api").turn = "question";
  assert.equal(longWaitOf(asked, "r-api"), null);
  const registered = fixture();
  cross(registered);
  registered.sessions.find(s => s.id === "s-api").status = "Unconfirmed";
  const session = sessionsOf(registered).find(s => s.id === "r-api");
  assert.deepEqual(session.longWait, wait(63, 13));
  assert.equal(Object.hasOwn(memberSessionRows(sessionsOf(registered), "api", { now: NOW }).find(row => row.id === "s:r-api"), "longWait"), false, "the row shows Unconfirmed, not Waiting");
  // An empty or malformed report is nothing.
  assert.equal(longWaitOf({ live: [{ id: "x", turn: "running", longWait: [] }] }, "x"), null);
  assert.equal(longWaitOf({ live: [{ id: "x", turn: "running", longWait: "yes" }] }, "x"), null);
  assert.equal(longWaitOf({}, "x"), null);
});

test("the wait label counts whole minutes: 1h03 after sixty-three, minutes before an hour", () => {
  assert.equal(waitLabel(63 * 60000), "1h03");
  assert.equal(waitLabel(60 * 60000), "1h00");
  assert.equal(waitLabel(150 * 60000 + 59000), "2h30");
  assert.equal(waitLabel(59 * 60000), "59m");
  assert.equal(waitLabel(0), "0m");
  assert.equal(waitLabel(undefined), "0m");
  assert.equal(waitLabel("soon"), "0m");
});

test("the team page draws ◔ Waiting with how long in place of ● Working, and nothing else on screen changes", () => {
  const before = fixture();
  const after = fixture();
  cross(after);
  const screenOf = snapshot => renderAgents(viewOf(snapshot, { kind: "team", teamId: "team", tab: "org" }, orgOf(snapshot)), 120, 30, NOW);
  const [headerBefore, ...bodyBefore] = screenOf(before);
  const [headerAfter, ...bodyAfter] = screenOf(after);
  assert.equal(headerAfter, headerBefore, "the top bar is byte for byte what it was: no ◔, and its ● count is untouched");
  assert.match(stripAnsi(headerAfter), /● 3 Working/);
  const screen = text(bodyAfter);
  assert.match(screen, /├─ API[\s\S]*◔ Waiting 1h03 · 1 task/);
  assert.match(screen, /└─ ◔ Canary watch[\s\S]*Waiting 1h03/);
  assert.match(screen, /├─ DB[\s\S]*◔ Waiting 1h10/);
  assert.match(screen, /├─ ● r-lead[\s\S]*Working/, "a conversation that really works is drawn as before");
  assert.match(screen, /└─ ● r-db-2[\s\S]*Working/, "DB's other conversation is drawn as before");
  assert.match(screen, /└─ Web[\s\S]*Idle/);
  assert.equal((screen.match(/◔/g) || []).length, 4, "two member rows and two conversation rows");
  // The sidebar's team row says ● 2 instead of ● 3, and carries no ◔. A frame line holds the
  // sidebar, then the divider, then the main pane: only what is left of the divider counts.
  const sidebarPart = line => stripAnsi(line).split("│")[0];
  const teamRowBefore = bodyBefore.find(line => /● Product/.test(sidebarPart(line)));
  const teamRowAfter = bodyAfter.find(line => /● Product/.test(sidebarPart(line)));
  assert.ok(teamRowBefore && teamRowAfter, "the team row is on screen");
  assert.match(sidebarPart(teamRowBefore), /● 3\s*$/);
  assert.match(sidebarPart(teamRowAfter), /● 2\s*$/);
  assert.equal(sidebarPart(teamRowAfter).includes("◔"), false);
  assert.equal(bodyAfter.filter(line => sidebarPart(line).includes("◔")).length, 0, "the sidebar never draws ◔");
  // Every frame line without a waiting row or the team row is drawn exactly as before: the
  // team row shares its line with the API member row, so four lines carry all five changes.
  const changed = bodyAfter.filter((line, index) => line !== bodyBefore[index]);
  const expected = [[/● Product\s+● 2/, /├─ API\s+◔ Waiting 1h03/], [/└─ ◔ Canary watch\s+Waiting 1h03/], [/├─ DB\s+◔ Waiting 1h10/], [/├─ ◔ r-db-1\s+Waiting 1h10/]];
  assert.equal(changed.length, 4, changed.map(line => stripAnsi(line).trim()).join(" | "));
  for (const [index, line] of changed.entries()) {
    for (const pattern of expected[index]) assert.match(stripAnsi(line), pattern);
  }
  for (const [width, rows] of [[40, 12], [52, 14], [60, 20], [84, 24]]) {
    const lines = screenOf(after);
    const fitted = renderAgents(viewOf(after, { kind: "team", teamId: "team", tab: "org" }, orgOf(after)), width, rows, NOW);
    bounded(fitted, width, rows);
    // Narrow trees draw Working as ● alone; Waiting is ◔ alone there, and in words from 60 columns.
    if (width >= 60) assert.match(text(fitted), /Waiting 1h03/, "the label fits at " + width);
    else assert.match(text(fitted), /◔/, "the glyph survives at " + width);
  }
});

test("the Inbox never lists a long wait, and its page is byte for byte what it was", () => {
  const before = fixture();
  before.tasks.push({ id: "t-web", teamId: "team", assigneeAgentId: "web", brief: "Pick a date", status: "blocked", blockedOn: { responder: "user", action: "Pick a date" } });
  const after = structuredClone(before);
  cross(after);
  assert.deepEqual(inboxItems(after).map(item => item.id), inboxItems(before).map(item => item.id));
  assert.equal(inboxItems(after).some(item => item.agentId === "api" || item.agentId === "db"), false);
  const screenOf = snapshot => renderAgents(viewOf(snapshot, { kind: "inbox" }, inboxRows(snapshot)), 120, 24, NOW);
  assert.equal(screenOf(after).join("\n"), screenOf(before).join("\n"));
  assert.equal(text(screenOf(after)).includes("◔"), false);
});

test("the Background page draws ◔ and Waiting for a conversation held in a wait loop", () => {
  const before = fixture();
  const after = fixture();
  cross(after);
  const screenOf = snapshot => renderAgents(viewOf(snapshot, { kind: "background" }, backgroundRows(snapshot, null, { now: NOW })), 120, 24, NOW);
  const screen = text(screenOf(after));
  assert.match(screen, /◔ API[\s\S]*Waiting 1h03/);
  assert.match(screen, /● Lead[\s\S]*2h/, "a conversation that really works is drawn as before");
  assert.equal(text(screenOf(before)).includes("◔"), false);
  for (const [width, rows] of [[40, 12], [60, 20], [84, 24]]) bounded(renderAgents(viewOf(after, { kind: "background" }, backgroundRows(after, null, { now: NOW })), width, rows, NOW), width, rows);
  assert.match(text(renderAgents(viewOf(after, { kind: "background" }, backgroundRows(after, null, { now: NOW })), 84, 24, NOW)), /Waiting 1h03/, "the label survives beside the sidebar");
});

test("the detail panel says what is being waited on and that Rind only reports it; the legend explains ◔", () => {
  const snapshot = fixture();
  cross(snapshot);
  const sessions = sessionsOf(snapshot);
  const view = viewOf(snapshot, { kind: "team", teamId: "team", tab: "org" }, orgOf(snapshot));
  const member = text(detailLines(view, view.entries.find(row => row.id === "m:api"), 46, 20));
  assert.match(member, /◔ Waiting 1h03/);
  assert.match(member, /Waiting  13 timed-out waits\n {9}python3 wait_gate\.py/, "how many waits timed out, then what is waited on");
  assert.match(member, /Rind only reports this and does not step in\.\s*Join the conversation to watch or step in\./);
  const conversation = text(detailLines(view, view.entries.find(row => row.id === "s:r-api"), 46, 20));
  assert.match(conversation, /◔ Waiting 1h03/);
  assert.match(conversation, /13 timed-out waits/);
  const lead = text(detailLines(view, view.entries.find(row => row.id === "m:lead"), 46, 20));
  assert.equal(lead.includes("◔"), false);
  assert.equal(lead.includes("timed-out"), false);
  const live = text(detailLines(view, backgroundRows(snapshot, null, { now: NOW }).find(row => row.id === "live:r-api"), 46, 20));
  assert.match(live, /◔ Waiting 1h03 · running 2h/);
  assert.match(live, /Rind only reports this/);
  const help = text(helpGroups().find(group => group.title === "Status").items.map(([glyph, label]) => glyph + " " + label));
  assert.match(help, /◔ Waiting on a task; resumes by itself/);
  assert.match(help, /● Working/, "● still means Working");
});

test("in the panel a 120-column terminal gives, the count stays whole on its own line and a long command is cut at its end, never ahead of the count", () => {
  // What a real member waited on: a quoted interpreter and the script it runs, longer than the
  // 27 cells the panel gives a value there. With the count after the command it was the count
  // that disappeared.
  const command = '"/usr/bin/node" "/tmp/rind-agents-long-wait-page-abc/fixture/HELD_JOB.mjs"';
  const panel = (timedOut, width) => {
    const snapshot = fixture();
    snapshot.live.find(item => item.id === "r-api").longWait = [wait(63, timedOut, command)];
    const view = viewOf(snapshot, { kind: "team", teamId: "team", tab: "org" }, orgOf(snapshot));
    const lines = detailLines(view, view.entries.find(row => row.id === "m:api"), width, 27).map(stripAnsi);
    // "Waiting" on a line of its own in a 29-cell panel; beside the value in a wider one.
    const at = lines.findIndex(line => line.startsWith("Waiting"));
    assert.ok(at >= 0, lines.join("\n"));
    return { lines, at };
  };
  const narrow = panel(13, 29);
  assert.deepEqual(narrow.lines.slice(narrow.at, narrow.at + 4), ["Waiting", "  13 timed-out waits", '  "/usr/bin/node"', '  "/tmp/rind-agents-long-wai…']);
  assert.equal(narrow.lines[narrow.at + 4], "Folder", "what comes after the fact is unchanged");
  // One wait, in the singular; a five-digit count still fits.
  assert.equal(panel(1, 29).lines[panel(1, 29).at + 1], "  1 timed-out wait");
  assert.equal(panel(12345, 29).lines[panel(12345, 29).at + 1], "  12345 timed-out waits");
  // A wider panel puts the label beside the value: same order, same cut.
  const wide = panel(13, 46);
  assert.equal(wide.lines[wide.at], "Waiting  13 timed-out waits");
  assert.equal(wide.lines[wide.at + 1], "         " + '"/usr/bin/node"');
  assert.ok(wide.lines[wide.at + 2].startsWith("         ") && wide.lines[wide.at + 2].endsWith("…"), wide.lines[wide.at + 2]);
  assert.equal(wide.lines[wide.at + 3], "Folder   /w/api");
});
