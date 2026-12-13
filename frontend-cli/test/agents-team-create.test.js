// The New team form resolves the optional workspace root like every other
// folder input, because the management service runs elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { emptyAgentsSnapshot } from "../lib/agents-model.js";
import { createActions } from "../lib/agents-actions.js";
import { resolveInputPath } from "../lib/path-input.js";

function fakeUi() {
  const requests = [], forms = [];
  const ui = {
    view: { snapshot: emptyAgentsSnapshot() },
    form: (title, fields, submit) => forms.push({ title, fields, submit }),
    async request(method, params) {
      requests.push([method, params]);
      return method === "createTeam" ? { id: "t1", name: params.name } : {};
    },
    resolvePath: value => resolveInputPath(value),
    openTeam: () => {},
    choose: () => {},
    notify: () => {},
  };
  return { ui, requests, forms };
}

test("the New team form resolves the workspace root from ~ and relative paths", async () => {
  const { ui, requests, forms } = fakeUi();
  const actions = createActions(ui);
  actions.createTeam();
  await forms[0].submit({ name: "Alpha", createRoot: "~/rind-teams" });
  assert.deepEqual(requests[0], ["createTeam", { name: "Alpha", createRoot: path.join(os.homedir(), "rind-teams") }]);
  actions.createTeam();
  await forms[1].submit({ name: "Beta", createRoot: "  sub/teams  " });
  assert.deepEqual(requests[1], ["createTeam", { name: "Beta", createRoot: path.resolve(process.cwd(), "sub/teams") }]);
});

test("an empty workspace root stays omitted so the service keeps its own default", async () => {
  const { ui, requests, forms } = fakeUi();
  const actions = createActions(ui);
  actions.createTeam();
  await forms[0].submit({ name: "Solo", createRoot: "" });
  assert.deepEqual(requests[0], ["createTeam", { name: "Solo" }]);
  assert.ok(!("createRoot" in requests[0][1]));
  actions.createTeam();
  await forms[1].submit({ name: "Duo", createRoot: "   " });
  assert.deepEqual(requests[1], ["createTeam", { name: "Duo" }]);
});
