// The whole chain, from a member's real wait loop to the user's screen, with the shared
// Runtime (brought down to a 1.5 s threshold), the management service and the Agents page all
// real, and no window having the member's conversation open. What the Runtime reports is what
// the page draws: ◔ Waiting where ● Working stood, on the member's row, its conversation's
// row, the panel about it and the Background page; the top bar, the sidebar and the Inbox as
// they were; the team's ● leaving the member out. The member's status stays Working throughout,
// the label goes once the wait is over, and the model is never told. A page opened after the
// report shows it at once, also when the service was started again in between and knows the
// report from nothing but the Runtime's list.
// A third case, skipped unless RIND_LONG_WAIT_SOAK=1, runs the same chain for a quarter of an
// hour at a slower pace (7 s hops, a 90 s threshold, 120 timed-out waits) and checks every
// report, the minutes on the screen and what the processes hold on to.
import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../agent-management/dist/client.js";
import { managementPaths } from "../../agent-management/dist/paths.js";
import { startSharedServer } from "../../runtime/dist/client/shared-server.js";
import { connectSharedRuntime, createSharedRuntimeClient, sharedRuntimePaths } from "../../runtime/dist/client/shared-runtime.js";
import { configureFixtureHome, startWaitLoopFixtureProvider, writeHeldJob } from "../../runtime/test/helpers/fixture-provider.mjs";
import { runAgentsPage } from "../lib/agents-page.js";
import { stripAnsi } from "../lib/text-width.js";
import { harness } from "./helpers/agents-harness.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
// A 1.5 s threshold, so the model's real 1 s waits cross it on the second hop.
const THRESHOLD_MS = "1500";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail("Timed out waiting for " + what);
}

// A real management service in a temporary home whose model is the wait-loop fixture, and
// a held job the test ends by writing a file. The Runtime's threshold is read from the
// environment by the worker, whoever starts it, and this process must take the harness's
// home for its own: both are set here and put back when the test ends.
async function setup(t, prefix, threshold = THRESHOLD_MS) {
  const previous = { home: process.env.RIND_HOME, threshold: process.env.RIND_LONG_WAIT_MS };
  process.env.RIND_LONG_WAIT_MS = threshold;
  const h = await harness({ prefix });
  process.env.RIND_HOME = h.home;
  const files = path.join(h.home, "fixture");
  await mkdir(files);
  const job = await writeHeldJob(path.join(files, "HELD_JOB.mjs"), path.join(files, "held-done.txt"));
  const fixture = await startWaitLoopFixtureProvider({ script: job.script });
  await configureFixtureHome(h.home, fixture.baseUrl);
  // What must stop before the home goes; the last started is the first stopped. Each on its
  // own, so that one failing to stop never keeps the others from trying.
  const stops = [];
  t.after(async () => {
    await writeFile(job.doneFile, "1", "utf8").catch(() => {});
    for (const stop of stops.reverse()) {
      try { await stop(); } catch {}
    }
    await h.cleanup();
    await fixture.close();
    for (const [key, name] of [["home", "RIND_HOME"], ["threshold", "RIND_LONG_WAIT_MS"]]) {
      if (previous[key] === undefined) delete process.env[name];
      else process.env[name] = previous[key];
    }
  });
  return { h, fixture, job, stops };
}

// What the service knows right now about one member's conversation, as the Runtime reports it.
const liveOf = (snapshot, agentId) => {
  const session = snapshot.sessions.find(item => item.agentId === agentId && item.runtimeSessionId);
  return session && snapshot.live.find(item => item.id === session.runtimeSessionId);
};
// No completion the model ever saw says a word about the long wait.
const neverTold = fixture => {
  assert.doesNotMatch(JSON.stringify(fixture.seenRequests), /long_wait|waited_ms|timed_out_waits|wait_timed_out/);
};

// The real Agents page on the harness's terminal; it ends with the test.
function openPage(h, stops, options) {
  const abort = new AbortController();
  const running = runAgentsPage({ launch: h.launch, input: h.input, output: h.output.output, manageInput: false, signal: abort.signal, openChat: async () => {}, ...options });
  stops.push(async () => { abort.abort(); await running; });
}

const frame = async h => (await h.output.flushAndGetViewport()).join("\n");
// A frame by parts: the top bar; then on every line the sidebar, the list and, where there
// is room, the panel about the selected row, each cut off from the next by │; then the key
// hints at the bottom. A notice ("✓ Up to date") takes a line of its own above the hints.
function parts(value) {
  const lines = stripAnsi(value).split("\n");
  const body = lines.slice(1).filter(line => line.includes("│") && !line.includes("Agents ›"));
  return {
    top: lines[0],
    side: body.map(line => line.split("│")[0]).join("\n"),
    list: body.map(line => line.split("│")[1]).join("\n"),
    panel: body.map(line => line.split("│").slice(2).join("│")).join("\n"),
    hints: lines.filter(line => line.trim()).at(-1),
  };
}
const flat = text => text.replace(/\s*\n\s*/g, " ");
// The sidebar's row for one team (its icon is the team's status: · when nothing moves, ● while
// a member works), and what stands at the row's end: ● N while members work, ! N when a task
// needs the user, nothing otherwise.
const teamRow = (side, name) => side.split("\n").find(line => new RegExp("^..\\S+ " + name + "(?=\\s|$)").test(line)) || "";
const badge = line => (/((?:● |! )\d+)\s*$/.exec(line) || [""])[0];
const count = (text, word) => (text.match(new RegExp(word, "g")) || []).length;
// A member's row in the list: the marker, then its guide and name. A conversation's row has
// its glyph between the two, so it never reads the same.
const memberRow = name => line => new RegExp("^. (?:[├└]─ )?" + name + "\\s").test(line);

// Waits for the screen to say so, pressing `key` once on the way when there is one.
async function showing(h, accepts, what, key) {
  const deadline = Date.now() + 30_000;
  let pressed = false;
  while (Date.now() < deadline) {
    const value = await frame(h);
    if (accepts(value)) return value;
    if (key && !pressed) { h.key(key); pressed = true; }
    await sleep(20);
  }
  assert.fail("Timed out waiting for " + what + ":\n" + (await frame(h)));
}
const sidebarHasFocus = value => parts(value).hints.includes("leave Rind");

// From one page of the sidebar to another by keyboard: Esc leaves the list for the sidebar on
// the row that is showing, `move` picks the row from there (k, j, g, G), and Enter comes back
// to the list.
async function visit(h, crumb, move) {
  await showing(h, sidebarHasFocus, "the sidebar to take the focus", "\x1b");
  for (const key of move.slice(0, -1)) h.key(key);
  await showing(h, value => parts(value).top.includes("Agents › " + crumb), crumb + " in the top bar", move.at(-1));
  return parts(await showing(h, value => !sidebarHasFocus(value), "the list to take the focus", "\r"));
}

// Brings the list's marker (›) onto the first row `accepts`, from wherever it is.
async function selectRow(h, accepts, what) {
  for (let presses = 0; presses < 24; presses++) {
    const rows = parts(await frame(h)).list.split("\n");
    const target = rows.findIndex(accepts);
    const marker = rows.findIndex(line => line.startsWith("›"));
    assert.ok(target >= 0, "no row is " + what + ":\n" + rows.join("\n"));
    if (target === marker) return;
    assert.ok(marker >= 0, "no row is marked:\n" + rows.join("\n"));
    h.key(target > marker ? "j" : "k");
    await sleep(40);
  }
  assert.fail("Could not move the marker onto " + what);
}

test("a task held in a wait loop is ◔ Waiting on a page that is already open, on the team and on Background, and nowhere else; the label goes when the job ends", { timeout: 120_000 }, async t => {
  const { h, fixture, job, stops } = await setup(t, "rind-agents-long-wait-page-");
  // A second client of the service, keeping every snapshot it is pushed.
  const paths = managementPaths(h.home);
  const snapshots = [];
  const recorder = await connectClient({ endpoint: paths.endpoint, token: (await readFile(paths.token, "utf8")).trim(), onSnapshot: snapshot => snapshots.push(snapshot) });
  stops.push(async () => recorder.close());
  const team = await h.client.request("createTeam", { name: "Ops" });
  // The first member added to a team becomes its leader.
  const builder = await h.client.request("createWorkspace", { teamId: team.id, name: "Builder" });
  const watcher = await h.client.request("createWorkspace", { teamId: team.id, name: "Watcher" });
  await recorder.request("subscribe", {});
  const last = () => snapshots.at(-1);

  openPage(h, stops, { initialTeamId: team.id });
  const before = parts(await showing(h, value => { const p = parts(value); return p.list.includes("Builder") && p.list.includes("Watcher"); }, "the team page"));
  assert.equal(count(before.list + before.panel, "◔"), 0, "nothing is waiting");
  assert.doesNotMatch(before.top, /Working/, "nobody is working");
  assert.equal(badge(teamRow(before.side, "Ops")), "", "the team's row carries no ● while nobody works");
  await selectRow(h, memberRow("Builder"), "Builder's row");

  // The user gives both members a task. Watcher starts a job nothing will announce and
  // collects it with blocking waits; Builder only works, for a while, on its first reply.
  await Promise.all([
    h.client.request("assignTask", { teamId: team.id, assigneeAgentId: watcher.id, brief: "Hold the job and wait for it. LOOP=120 REPORT", start: true }),
    h.client.request("assignTask", { teamId: team.id, assigneeAgentId: builder.id, brief: "Think the plan through. WORK=12 REPORT", start: true }),
  ]);

  // 1) Past the threshold, while the other member really works.
  const both = parts(await showing(h, value => value.includes("◔"), "◔ on the team page"));
  const reported = await until(() => { const snapshot = last(); return liveOf(snapshot, watcher.id)?.longWait?.length && snapshot; }, "the service's snapshot to carry the report");
  const wait = liveOf(reported, watcher.id).longWait[0];
  assert.match(wait.command, /HELD_JOB\.mjs"$/);
  assert.ok(wait.waited_ms >= 1500 && wait.timed_out_waits >= 2, `two real 1 s waits (${wait.waited_ms}ms, ${wait.timed_out_waits})`);
  assert.match(both.top, /● 2 Working/, "the top bar counts both members as Working, as it always did");
  assert.equal(count(both.top + both.side + both.hints, "◔"), 0, "the top bar, the sidebar and the hints never draw ◔");
  const memberStates = snapshot => snapshot.memberships.filter(member => member.teamId === team.id).map(member => (member.agentId === builder.id ? "Builder " : "Watcher ") + member.status).join(", ");
  assert.equal(badge(teamRow(both.side, "Ops")), "● 1", "the team's ● leaves out the member that is only waiting\n" + both.side + "\n" + memberStates(reported));
  assert.match(both.list, /Watcher[^\n]*◔ Waiting 0m/, "the member's row");
  assert.match(both.list, /Builder[^\n]*● Working/, "a member that really works is drawn as before");
  assert.match(both.list, /Watcher[^\n]*\n[^\n]*[├└]─ ◔ [^\n]*Waiting 0m/, "its conversation's row");
  assert.equal(count(both.list, "◔"), 2, "the member's row and its conversation's row");
  assert.doesNotMatch(both.panel, /◔/, "the panel is about the selected row, Builder, who is not waiting");
  assert.match(both.panel, /● Working/);
  // The panel says so once the waiting member is the selected row: the state, what is waited
  // on and how many waits have timed out, and that Rind only reports it.
  await selectRow(h, memberRow("Watcher"), "Watcher's row");
  const waitsSaid = value => Number(/(\d+) timed-out waits?/.exec(flat(parts(value).panel))?.[1]);
  const chosen = await showing(h, value => /◔ Waiting 0m/.test(parts(value).panel) && waitsSaid(value) >= 2, "the panel to describe Watcher's wait");
  assert.match(flat(parts(chosen).panel), /Rind only reports this and does not step in\./);
  assert.equal(count(parts(chosen).list, "◔"), 2, "selecting the row changes the panel, not the list");
  await selectRow(h, memberRow("Builder"), "Builder's row");
  const background = await visit(h, "Background", ["k"]);
  assert.match(background.list, /◔ Watcher[^\n]*Waiting 0m/, "Running now draws the waiting conversation with ◔");
  assert.match(background.list, /● Builder[^\n]*Ops/, "and one that really works as before");
  assert.match(background.top, /● 2 Working/);
  assert.equal(count(background.top + background.side + background.hints, "◔"), 0);
  await visit(h, "Ops", ["j"]);

  // 2) The other member is done: the waiting member is the only one working, and the top
  //    bar and the team row now say different things about it.
  const alone = parts(await showing(h, value => /● 1 Working/.test(parts(value).top), "the top bar to count the waiting member alone"));
  assert.equal(badge(teamRow(alone.side, "Ops")), "", "nothing moves in the team: the team's ● is gone");
  assert.equal(count(alone.top + alone.side + alone.hints, "◔"), 0);
  assert.match(alone.list, /Watcher[^\n]*◔ Waiting 0m/);
  assert.equal(count(alone.list, "◔"), 2, "still the member's row and its conversation's row");
  const inbox = await visit(h, "Inbox", ["g"]);
  assert.equal(count(inbox.list + inbox.panel + inbox.side + inbox.top, "◔"), 0, "the Inbox never draws ◔");
  assert.equal((inbox.list + "\n" + inbox.panel).includes("Watcher"), false, "and says nothing about the waiting member");
  assert.match(inbox.list + "\n" + inbox.panel, /Think the plan through/, "the other member's delivery is listed as any other");
  await visit(h, "Ops", ["G", "k"]);
  // A refresh reads the same snapshot back.
  h.key("r");
  const refreshed = parts(await showing(h, value => value.includes("Up to date") && value.includes("◔"), "a refresh to keep the label"));
  assert.match(refreshed.list, /Watcher[^\n]*◔ Waiting 0m/);
  // Each later wait reaches the page: the panel counts them as they time out.
  await selectRow(h, memberRow("Watcher"), "Watcher's row");
  const firstSaid = waitsSaid(await showing(h, value => waitsSaid(value) >= 2, "the panel to count the waits"));
  await showing(h, value => waitsSaid(value) > firstSaid, "the next wait to reach the panel");

  // 3) The job ends: the wait returns, the member finishes its task, and nothing is left.
  assert.ok((await frame(h)).includes("◔"), "the member is still waiting when the job ends");
  await writeFile(job.doneFile, "1", "utf8");
  await showing(h, value => !value.includes("◔"), "◔ to leave the team page");
  const settled = await until(() => { const snapshot = last(); return snapshot.runs.length >= 2 && snapshot.runs.every(run => !["starting", "running"].includes(run.status)) && snapshot; }, "both tasks to finish");
  const after = parts(await showing(h, value => !/Working/.test(parts(value).top), "the top bar to count nobody"));
  assert.equal(count(after.list + after.panel, "◔"), 0);
  assert.equal(badge(teamRow(after.side, "Ops")).startsWith("●"), false, "no ● on the team row once nothing works");
  assert.doesNotMatch(after.list, /Watcher[^\n]*Working/);
  assert.equal(liveOf(settled, watcher.id)?.turn, "idle");
  assert.equal(liveOf(settled, watcher.id)?.longWait ?? null, null, "the report is withdrawn");
  assert.deepEqual(settled.tasks.map(task => task.status), ["done", "done"], "both tasks were delivered");

  // 4) All the while, the service passed the report on and changed nothing else: the
  //    member and its conversation stayed Working in every snapshot that carried it.
  const whileWaiting = snapshots.filter(snapshot => liveOf(snapshot, watcher.id)?.longWait?.length);
  assert.ok(whileWaiting.length >= 5, `the report was pushed again as the member kept waiting (${whileWaiting.length} snapshots)`);
  for (const snapshot of whileWaiting) {
    assert.equal(snapshot.memberships.find(member => member.agentId === watcher.id)?.status, "Working");
    assert.equal(snapshot.sessions.find(item => item.agentId === watcher.id && item.runtimeSessionId)?.status, "Working");
    assert.equal(JSON.stringify(snapshot).includes('"Waiting"'), false, "Waiting is a drawing, not a status");
  }
  assert.ok(fixture.seenRequests.length >= 15, `the fixture answered every completion (${fixture.seenRequests.length})`);
  neverTold(fixture);
});

test("a member already past the threshold is ◔ Waiting from the first frame of a page opened after the service started again: the new service knows the report from the Runtime's list", { timeout: 120_000 }, async t => {
  const { h, fixture, job, stops } = await setup(t, "rind-agents-long-wait-attach-");
  const host = await startSharedServer({ rindHome: h.home, repoRoot });
  stops.push(() => host.close());
  // The member and its team exist first: a window reaches a member's conversation only
  // through the service. The window does what every window does (agents-session.js): it
  // attaches the conversation to the service, asks the service for the conversation's tools,
  // and opens the conversation in the Runtime with them. The two must agree: a conversation
  // keeps the tools it was opened with while it runs, and the Runtime refuses a service that
  // brings others. The window gives the conversation a history and closes: from here on
  // nothing has it open.
  const workspace = path.join(h.home, "Watcher");
  await mkdir(workspace);
  const team = await h.client.request("createTeam", { name: "Ops" });
  const watcher = await h.client.request("registerAgent", { workspace, name: "Watcher" });
  await h.client.request("addMember", { teamId: team.id, agentId: watcher.id });
  const conversation = await h.client.request("attachSession", { agentId: watcher.id, teamId: team.id, shared: true });
  const externalTools = await h.client.request("sessionTools", { sessionId: conversation.id });
  assert.ok(externalTools?.tools?.length, "the service names the member's tools");
  const window = createSharedRuntimeClient({ rindHome: h.home, repoRoot, cliArgs: ["--cwd", workspace], externalTools, onMessage() {} });
  await window.request("initialize");
  const info = await window.request("session/create", {});
  await h.client.request("bindSession", { sessionId: conversation.id, runtimeSessionId: info.session_id });
  await window.request("session/prompt", { session_id: info.session_id, input: "hello" });
  await window.shutdown();
  // Another client of the Runtime, as `rind send` is: it watches nothing and starts nothing.
  const peer = await connectSharedRuntime({ rindHome: h.home, start: false });
  stops.push(() => peer.close());
  await peer.request("runtime/observe", {});
  const entry = async () => (await peer.request("runtime/sessions")).sessions.find(item => item.id === info.session_id);
  await until(async () => (await entry())?.turn === "idle", "the first turn to end");

  // `rind send` hands the closed conversation a wait. Waits of 6 s, so that once the report is
  // out there is a long moment in which nothing new can be pushed: whatever knows the report
  // in that moment read it off the Runtime.
  await peer.request("rind/session/deliver", { session_id: info.session_id, text: "Wait for the job. LOOP=2 HOP=6000" });
  const HOP_MS = 6000;
  const reportedAt = await until(async () => ((await entry())?.longWait?.length) && Date.now(), "the Runtime to report the long wait");

  // The service ends and starts again while the Runtime keeps hosting the conversation, as
  // when the daemon is killed or replaced under a long wait: the turn, the count and the
  // report all live in the Runtime and outlive the service. Nothing is attached to the
  // conversation in between.
  await h.stopService();
  assert.equal((await entry())?.turn, "running", "the turn outlives the service");

  // The service starts again with nothing but its saved state, and no page open: it attaches
  // to the Runtime, reads its list, and so knows the report and that the member is working.
  await h.startService();
  const known = await until(async () => {
    const snapshot = await h.client.request("snapshot");
    const member = snapshot.memberships.find(item => item.agentId === watcher.id);
    return liveOf(snapshot, watcher.id)?.longWait?.length && member?.status === "Working" && snapshot.sessions.find(item => item.agentId === watcher.id)?.status === "Working" && snapshot;
  }, "the service started again to know the report and the member working");
  const knownAt = Date.now();
  assert.ok(knownAt < reportedAt + HOP_MS, `the service knew it ${knownAt - reportedAt}ms after the report; the next wait could not have been reported before ${HOP_MS}ms`);
  assert.equal(liveOf(known, watcher.id).longWait[0].timed_out_waits, 1, "the first wait of 6 s, as the Runtime reported it");
  assert.match(liveOf(known, watcher.id).longWait[0].command, /HELD_JOB\.mjs"$/);

  // The user opens the page now. Its first frame that shows the team already carries ◔: no
  // frame before it drew the team without it.
  openPage(h, stops, { initialTeamId: team.id });
  let without = 0;
  const first = parts(await showing(h, value => {
    if (parts(value).list.includes("Watcher") && !value.includes("◔")) without += 1;
    return value.includes("◔");
  }, "◔ on the team page"));
  assert.equal(without, 0, "no frame drew the team without ◔");
  const shownAt = Date.now();
  assert.ok(shownAt < reportedAt + HOP_MS, `◔ came with the page, ${shownAt - reportedAt}ms after the report; the next wait could not have been reported before ${HOP_MS}ms`);
  assert.match(first.list, /Watcher[^\n]*◔ Waiting 0m/, "the member's row");
  assert.match(first.list, /[├└]─ ◔ [^\n]*Waiting 0m/, "its conversation's row");
  assert.equal(count(first.list, "◔"), 2, "the member's row and its conversation's row");
  assert.match(flat(first.panel), /◔ Waiting 0m/, "and the panel about the selected row, which is the member's");
  assert.match(first.top, /● 1 Working/);
  assert.equal(count(first.top + first.side + first.hints, "◔"), 0);
  assert.equal(badge(teamRow(first.side, "Ops")), "", "the team's ● leaves the member out");
  const withPage = await h.client.request("snapshot");
  assert.equal(liveOf(withPage, watcher.id).watchers, 0, "no window has the conversation open, the page included");
  assert.equal(liveOf(withPage, watcher.id).longWait?.[0]?.timed_out_waits, 1, "what the page drew is what the Runtime reported");

  // The job ends: the wait returns at once and the label goes with the turn.
  await writeFile(job.doneFile, "1", "utf8");
  await showing(h, value => !value.includes("◔"), "◔ to leave the team page");
  const after = await until(async () => { const snapshot = await h.client.request("snapshot"); return liveOf(snapshot, watcher.id)?.turn === "idle" && snapshot; }, "the turn to end");
  assert.equal(liveOf(after, watcher.id).longWait ?? null, null, "the report is withdrawn");
  assert.equal(after.memberships.find(member => member.agentId === watcher.id)?.status, "Idle");
  const rest = parts(await showing(h, value => !/Working/.test(parts(value).top), "the top bar to count nobody"));
  assert.equal(count(rest.list + rest.panel, "◔"), 0);
  assert.equal(badge(teamRow(rest.side, "Ops")).startsWith("●"), false, "no ● on the team row once nothing works");
  assert.ok(fixture.seenRequests.length >= 4, `the fixture answered every completion (${fixture.seenRequests.length})`);
  neverTold(fixture);
});

// Not in the default run: a quarter of an hour of real time. RIND_LONG_WAIT_SOAK=1 turns it
// on. Started with --expose-gc, its footprint numbers are taken after a collection.
const SOAK = process.env.RIND_LONG_WAIT_SOAK ? false : "set RIND_LONG_WAIT_SOAK=1: it takes about 15 minutes of real time";

test("at a slower pace, over more hops than all but the extreme real cases, every report reaches the screen, the minutes follow the waits and nothing accumulates", { timeout: 26 * 60_000, skip: SOAK }, async t => {
  // Thirteen 7 s hops cross a 90 s threshold, and minute boundaries fall between hops, as
  // they do for real. 120 hops is beyond the 99th percentile of real tasks (48 waits) and
  // five times the 2026-12-15 case (25).
  const HOP_MS = 7000, THRESHOLD_MS = 90_000, HOPS = 120;
  const { h, fixture, job, stops } = await setup(t, "rind-agents-long-wait-soak-", String(THRESHOLD_MS));
  const paths = managementPaths(h.home);
  const snapshots = [];
  const recorder = await connectClient({ endpoint: paths.endpoint, token: (await readFile(paths.token, "utf8")).trim(), onSnapshot: snapshot => snapshots.push(snapshot) });
  await recorder.request("subscribe", {});
  stops.push(async () => recorder.close());
  const last = () => snapshots.at(-1);
  const team = await h.client.request("createTeam", { name: "Ops" });
  const watcher = await h.client.request("createWorkspace", { teamId: team.id, name: "Watcher" });
  // What the processes hold on to: this one, which runs the page and the service, and the
  // Runtime's two, the host and its worker, by the pids the host writes to its record. Linux
  // only; without /proc it is null and nothing is said about the Runtime's size. This
  // process's heap is reported, never asserted: the test itself keeps every request the model
  // made with all of its history, which grows with the square of the hops, and that is kept
  // next to it as `keptKb`.
  const residentKb = async pid => Number(/VmRSS:\s+(\d+)/.exec(await readFile(`/proc/${pid}/status`, "utf8").catch(() => ""))?.[1] || 0);
  const runtimeRss = async () => {
    const record = await readFile(sharedRuntimePaths(h.home).record, "utf8").then(JSON.parse).catch(() => null);
    const sizes = await Promise.all([record?.pid, record?.workerPid].filter(Boolean).map(residentKb));
    return sizes.length && sizes.every(kb => kb > 0) ? sizes.reduce((sum, kb) => sum + kb, 0) : null;
  };
  const keptKb = () => Math.round((Buffer.byteLength(JSON.stringify(fixture.seenRequests)) + Buffer.byteLength(JSON.stringify(snapshots))) / 1024);
  const footprint = async label => {
    for (let i = 0; i < 3 && global.gc; i++) { global.gc(); await sleep(40); }
    return { label, collected: Boolean(global.gc), heapKb: Math.round(process.memoryUsage().heapUsed / 1024), keptKb: keptKb(), handles: process._getActiveHandles().length, requests: process._getActiveRequests().length, runtimeRssKb: await runtimeRss() };
  };

  openPage(h, stops, { initialTeamId: team.id });
  await showing(h, value => parts(value).list.includes("Watcher"), "the team page");
  await selectRow(h, memberRow("Watcher"), "Watcher's row");
  await h.client.request("assignTask", { teamId: team.id, assigneeAgentId: watcher.id, brief: "Hold the job and wait for it. LOOP=200 HOP=" + HOP_MS + " REPORT", start: true });
  const sessionId = await until(() => liveOf(last(), watcher.id)?.id, "the Runtime to list the conversation");
  // The Runtime's own reports, each with the moment it reached an observer. Attached once the
  // Runtime is up and well before the first report, which comes thirteen hops in.
  const reports = [];
  const peer = await connectSharedRuntime({ rindHome: h.home, start: false, onMessage: message => { if (message?.event?.type === "long_wait_changed") reports.push({ at: Date.now(), sessionId: message.event.session_id, waits: message.event.long_wait }); } });
  stops.push(() => peer.close());
  await peer.request("runtime/observe", {});

  // The screen from here on, kept as it first shows each state: the minutes on the member's
  // row and the count in the panel. Sampled until the panel has counted HOPS waits, with a
  // footprint taken after the first report, halfway, and at the end.
  const waitsOf = value => Number(/(\d+) timed-out waits?/.exec(flat(parts(value).panel))?.[1]);
  const screen = [], marks = [];
  const due = [1, HOPS / 2, HOPS], names = ["after the first report", "halfway", "after " + HOPS + " reports"];
  let previous = "";
  const deadline = Date.now() + 24 * 60_000;
  while (Date.now() < deadline) {
    const value = await frame(h);
    const row = /Watcher[^\n]*◔ Waiting (\d+)m/.exec(parts(value).list);
    const said = row ? waitsOf(value) : 0;
    const state = row ? row[1] + "m/" + said : "none";
    if (state !== previous) { screen.push({ at: Date.now(), minutes: row ? Number(row[1]) : null, count: row ? said : null }); previous = state; }
    if (marks.length < due.length && said >= due[marks.length]) marks.push(await footprint(names[marks.length]));
    if (said >= HOPS) break;
    await sleep(100);
  }
  const shown = screen.filter(state => state.count !== null);
  assert.equal(shown.at(-1)?.count, HOPS, "the screen counted " + HOPS + " waits; it counted " + shown.at(-1)?.count + " in " + Math.round((Date.now() - (shown[0]?.at || Date.now())) / 1000) + " s");

  // The job ends while the member sits in a wait: the wait returns, the member reports, and
  // the label goes.
  await writeFile(job.doneFile, "1", "utf8");
  await showing(h, value => !value.includes("◔"), "◔ to leave the team page");
  const settled = await until(() => { const snapshot = last(); return snapshot.runs.length >= 1 && snapshot.runs.every(run => !["starting", "running"].includes(run.status)) && liveOf(snapshot, watcher.id)?.turn === "idle" && snapshot; }, "the task to finish and the turn to end");

  // 1) What the Runtime reported: one task, one report after each timed-out wait from the
  //    thirteenth on, and its count of time never far from the clock: each wait counted at its
  //    length, and between two reports nothing passed but the model's turn.
  const mine = reports.filter(report => report.sessionId === sessionId);
  const filled = mine.filter(report => report.waits.length > 0);
  const firstHop = Math.ceil(THRESHOLD_MS / HOP_MS);
  const hops = filled.map(report => report.waits[0].timed_out_waits);
  const waited = filled.map(report => report.waits[0].waited_ms);
  assert.equal(hops.length, HOPS - firstHop + 1, "as many reports as timed-out waits past the threshold");
  assert.deepEqual(filled.map(report => report.waits.length), hops.map(() => 1), "one task is waited on, and the report never grows");
  assert.deepEqual(hops, hops.map((_, index) => firstHop + index), "one report after each timed-out wait: none missing, none twice");
  assert.ok(waited[0] >= THRESHOLD_MS && waited[0] < THRESHOLD_MS + HOP_MS + 3000, `the first report came with ${waited[0]} ms waited`);
  let slowestTurn = 0;
  for (let index = 1; index < filled.length; index++) {
    const counted = waited[index] - waited[index - 1], seen = filled[index].at - filled[index - 1].at;
    assert.ok(counted >= HOP_MS && counted <= HOP_MS + 3000, `hop ${hops[index]}: the Runtime counted ${counted} ms for a ${HOP_MS} ms wait`);
    // The model's turn between two waits, with the slack of when each report was delivered.
    assert.ok(seen - counted >= -1500 && seen - counted <= 3000, `hop ${hops[index]}: ${seen} ms passed between the reports for ${counted} ms of wait`);
    slowestTurn = Math.max(slowestTurn, seen - counted);
  }
  const outsideTheWaits = (filled.at(-1).at - filled[0].at) - (waited.at(-1) - waited[0]);
  assert.equal(mine.at(-1)?.waits.length, 0, "the last report clears it");

  // 2) What the screen showed: every report, as the next count, with the minutes the Runtime
  //    waited; nothing before the first report, and nothing between reports.
  assert.deepEqual(shown.map(state => state.count), hops, "every report reached the screen as the next count, in order, and nothing else changed the screen");
  assert.deepEqual(shown.map(state => state.minutes), waited.map(ms => Math.floor(ms / 60000)), "the minutes on the row are the Runtime's waited time in whole minutes");
  assert.ok(shown[0].at >= filled[0].at - 200, "nothing was drawn before the first report");
  const lag = shown.map((state, index) => state.at - filled[index].at);
  assert.ok(lag.every(ms => ms >= -200 && ms <= 2000), `every report was on screen within 2 s of reaching the Runtime's observer; the slowest took ${Math.max(...lag)} ms`);
  const changes = shown.flatMap((state, index) => index === 0 || state.minutes !== shown[index - 1].minutes ? [index] : []);
  const hopsPerMinute = changes.slice(1).map((change, index) => change - changes[index]);
  assert.ok(new Set(hopsPerMinute).size >= 2, "minute boundaries fell both on a hop and between hops: " + hopsPerMinute.join(","));
  assert.ok(shown.at(-1).minutes >= 12, `the minutes climbed to ${shown.at(-1).minutes}m`);
  const after = parts(await showing(h, value => !/Working/.test(parts(value).top), "the top bar to count nobody"));
  assert.equal(count(after.list + after.panel, "◔"), 0, "nothing is waiting once the job is done");
  assert.doesNotMatch(after.top, /Working/);

  // 3) What the service passed on, and that the member stayed Working the whole way.
  const pushed = snapshots.filter(snapshot => liveOf(snapshot, watcher.id)?.longWait?.length);
  assert.deepEqual([...new Set(pushed.map(snapshot => liveOf(snapshot, watcher.id).longWait[0].timed_out_waits))], hops, "the service passed every report on");
  for (const snapshot of pushed) {
    assert.equal(snapshot.memberships.find(member => member.agentId === watcher.id)?.status, "Working");
    assert.equal(snapshot.sessions.find(item => item.agentId === watcher.id && item.runtimeSessionId)?.status, "Working");
  }
  assert.equal(liveOf(settled, watcher.id)?.longWait ?? null, null, "the report is withdrawn");
  assert.equal(settled.memberships.find(member => member.agentId === watcher.id)?.status, "Idle");
  assert.deepEqual(settled.tasks.map(task => task.status), ["done"]);

  // 4) The model: as many waits timed out as the Runtime counted, one more came back at once
  //    because the job had ended, and it was never told. A wait shows the model the job's
  //    output and, while the job runs, a line saying the command is still running; nothing
  //    once it is not. Each result is read as it first appeared in a request.
  const shownToModel = new Map();
  for (const request of fixture.seenRequests) {
    for (const message of request.messages) {
      if (message.role === "tool" && /^call-/.test(message.tool_call_id || "") && !shownToModel.has(message.tool_call_id)) shownToModel.set(message.tool_call_id, String(message.content ?? ""));
    }
  }
  const waitsShown = [...shownToModel].filter(([id]) => /^call-wait-\d+$/.test(id)).map(([, content]) => content);
  assert.equal(waitsShown.length, HOPS + 1, "as many waits as timed out, and one more, which came back at once");
  assert.deepEqual(waitsShown.map(content => /^Command is still running as task/.test(content)), Array(HOPS).fill(true).concat(false), "each timed-out wait showed the model the command still running; the one after showed nothing running, and no wait followed it");
  assert.ok(shownToModel.has("call-hold") && shownToModel.has("call-report"), "the member held the job once and reported once");
  assert.equal([...shownToModel.keys()].at(-1), "call-report", "the report was its last call");
  neverTold(fixture);

  // 5) What the processes held on to from the first report to the last. Asserted: this
  //    process's handles and requests, which no record of the test's can inflate, and the
  //    Runtime's resident size, a process of its own. This process's heap is only reported,
  //    next to what the test itself kept.
  assert.equal(marks.length, 3, "three footprints were taken");
  const [first, half, end] = marks;
  t.diagnostic("report to screen, fastest and slowest: " + Math.min(...lag) + " ms, " + Math.max(...lag) + " ms; the slowest turn between two waits " + slowestTurn + " ms, " + outsideTheWaits + " ms of the " + Math.round((waited.at(-1) - waited[0]) / 1000) + " s of waiting in all; footprint " + JSON.stringify(marks));
  assert.ok(end.handles <= first.handles + 2 && end.requests <= first.requests + 2, `handles ${first.handles} → ${half.handles} → ${end.handles}, requests ${first.requests} → ${half.requests} → ${end.requests}`);
  if (first.runtimeRssKb !== null) assert.ok(end.runtimeRssKb <= first.runtimeRssKb + 64 * 1024, `the Runtime's resident size went from ${first.runtimeRssKb} KB to ${half.runtimeRssKb} KB to ${end.runtimeRssKb} KB`);
});
