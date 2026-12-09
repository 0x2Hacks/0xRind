// The whole hand-ordering chain, driven from the keyboard against a real
// management service: space opens the team panel, u/d swap the team, every
// move lands in cli-state.json, a refused end says so instead of moving,
// pressing r picks up an order another window saved, and a later move
// preserves foreign keys already in the file.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runAgentsPage } from "../lib/agents-page.js";
import { emptyAgentsSnapshot, sidebarRows } from "../lib/agents-model.js";
import { loadCliState, saveCliState, cliStatePath } from "../lib/cli-state-store.js";
import { harness } from "./helpers/agents-harness.js";

test("space on a team offers move up/down; moves persist, ends refuse, r syncs another window's order", { timeout: 40000 }, async t => {
  const h = await harness({ prefix: "rind-agents-team-order-" });
  const alpha = await h.client.request("createTeam", { name: "Alpha" });
  const beta = await h.client.request("createTeam", { name: "Beta" });
  const gamma = await h.client.request("createTeam", { name: "Gamma" });
  // cli-state.json must land in the harness home, never the real one.
  process.env.RIND_HOME = h.home;
  const abort = new AbortController();
  const running = runAgentsPage({ launch: h.launch, input: h.input, output: h.output.output, signal: abort.signal });
  t.after(async () => { delete process.env.RIND_HOME; abort.abort(); await running; await h.cleanup(); });
  const { key, visible, settle } = h;

  const savedOrder = async () => JSON.parse(await readFile(cliStatePath(h.home), "utf8")).teamOrder;
  // Sidebar rows only: keep the left column of each pane line (dropping the
  // breadcrumb, which also names the selected team) and read the "· Name"
  // team rows in top-to-bottom order.
  const expectOrder = async (first, second, third, label) => {
    const s = (await h.output.flushAndGetViewport()).join("\n");
    const sidebar = s.split("\n").filter(line => line.includes("│") && !line.includes("Agents ›")).map(line => line.split("│")[0]).join("\n");
    const names = [...sidebar.matchAll(/· (Alpha|Beta|Gamma)/g)].map(match => match[1]);
    const at = n => names.indexOf(n);
    assert.ok(at(first) >= 0 && at(first) < at(second) && at(second) < at(third), label + " — rows: " + JSON.stringify(names) + "\n" + s);
  };

  await visible("Gamma");
  await expectOrder("Alpha", "Beta", "Gamma", "without a saved order the sidebar is the creation order");

  // Select the last team from the top of the list and move it up one slot.
  key("G"); await settle(); key("k"); await visible("more actions");
  key(" "); await visible("Move up"); await visible("Move down");
  key("u"); await settle();
  await expectOrder("Alpha", "Gamma", "Beta", "Gamma moved above Beta");
  assert.deepEqual(await savedOrder(), [alpha.id, gamma.id, beta.id], "the move landed in cli-state.json");

  // Space again on the same (selected) team, back down; selection follows the team.
  key(" "); await visible("Move down");
  key("d"); await settle();
  await expectOrder("Alpha", "Beta", "Gamma", "moved back to the creation order");
  assert.deepEqual(await savedOrder(), [alpha.id, beta.id, gamma.id]);

  // The top team refuses to move up, with a word instead of a silent no-op.
  key("k"); await settle(); key("k"); await visible("more actions");
  key(" "); await visible("Move up");
  key("u"); await visible("already at the top");
  assert.deepEqual(await savedOrder(), [alpha.id, beta.id, gamma.id]);

  // Another window rewrites the file behind this one; r picks the order up.
  await writeFile(cliStatePath(h.home), JSON.stringify({ theme: "macchiato", teamOrder: [beta.id, alpha.id, gamma.id] }));
  key("r"); await visible("Up to date"); await settle();
  await expectOrder("Beta", "Alpha", "Gamma", "the sidebar now leads with Beta");

  // A move after the foreign write merges: the theme survives, the order is ours.
  key(" "); await visible("Move down");
  key("d"); await settle();
  const saved = JSON.parse(await readFile(cliStatePath(h.home), "utf8"));
  assert.equal(saved.theme, "macchiato", "foreign keys in cli-state.json survive a move");
  assert.deepEqual(saved.teamOrder, [beta.id, gamma.id, alpha.id]);
});

test("a corrupt or foreign cli-state degrades to the creation order; saving keeps foreign keys", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-team-order-state-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });

  await writeFile(cliStatePath(home), "{oops not json");
  assert.deepEqual(loadCliState(home), {}, "corrupt json reads as empty preferences");

  await writeFile(cliStatePath(home), JSON.stringify({ theme: "x", teamOrder: "not-a-list" }));
  const snapshot = emptyAgentsSnapshot();
  snapshot.teams.push({ id: "a", name: "A", createRoot: "/w" }, { id: "b", name: "B", createRoot: "/w" });
  const ids = sidebarRows(snapshot, loadCliState(home).teamOrder).filter(row => row.kind === "team").map(row => row.id);
  assert.deepEqual(ids, ["a", "b"], "a non-array order is ignored by the sidebar");

  assert.equal(saveCliState({ teamOrder: ["b", "a"] }, home), true);
  const saved = JSON.parse(await readFile(cliStatePath(home), "utf8"));
  assert.equal(saved.theme, "x", "saving the order keeps the keys already in the file");
  assert.deepEqual(saved.teamOrder, ["b", "a"]);
});
