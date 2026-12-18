// rind/tasks/running says what the worker is running in the background right now, across every
// conversation and both ways the model asked to be told of a task's end. A stop asks it before
// it stops anything, so it is read off the worker's own table of processes, and a Runtime that
// cannot answer is never taken for one with nothing running.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startSharedServer } from "../dist/client/shared-server.js";
import { connectSharedRuntime, runningBackgroundTasks } from "../dist/client/shared-runtime.js";
import { heldJob, runtimeWithToolCalls, unansweringRuntime, until } from "./helpers/background-runtime.mjs";

// What rind/task/list keeps from a task.
const PRIVATE_TASK_KEYS = ["pid", "committed", "delivered", "consumed", "worker_instance_id", "event_id", "type"];

test("rind/tasks/running names the background tasks the worker runs, both kinds and only those", { timeout: 60000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-tasks-running-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const manual = await heldJob(home, "MANUAL_JOB");
  const onExit = await heldJob(home, "ON_EXIT_JOB");
  const { host, sessionId, fixture } = await runtimeWithToolCalls(t, home, [
    { id: "call-manual", name: "bash", arguments: { command: manual.command, notify: "manual", yield_time_ms: 0 } },
    { id: "call-on-exit", name: "bash", arguments: { command: onExit.command, notify: "on_exit", yield_time_ms: 0 } },
    { id: "call-foreground", name: "bash", arguments: { command: "echo done-at-once" } },
  ], "Start the jobs.");
  const running = async () => (await host.request("rind/tasks/running")).tasks;
  const shape = task => [task.command, task.notify, task.handoff, task.status, task.owner_session_id];

  // Both jobs, and not the command that ran and ended inside the turn.
  assert.deepEqual((await running()).map(shape).sort(), [
    [manual.command, "manual", true, "running", sessionId],
    [onExit.command, "on_exit", true, "running", sessionId],
  ].sort());
  // The public shape rind/task/list gives, with nothing private in it.
  const listed = (await host.request("rind/task/list", { session_id: sessionId })).tasks;
  assert.deepEqual(Object.keys((await running())[0]).sort(), Object.keys(listed[0]).sort());
  for (const task of await running()) {
    for (const key of PRIVATE_TASK_KEYS) assert.equal(key in task, false, key);
  }
  // What a stop is told.
  assert.deepEqual(await runningBackgroundTasks({ rindHome: home }), { count: 2, unknown: false });

  // One job ends: one is left. The other ends: none.
  await writeFile(manual.doneFile, "done");
  await until(async () => (await running()).length === 1, "the manual job to end");
  assert.deepEqual((await running()).map(task => task.notify), ["on_exit"]);
  await writeFile(onExit.doneFile, "done");
  await until(async () => (await running()).length === 0, "the on_exit job to end");
  assert.deepEqual(await runningBackgroundTasks({ rindHome: home }), { count: 0, unknown: false });
  // An on_exit job wakes its conversation when it ends. That turn reaches the model once more,
  // and the Runtime is not stopped under it.
  await until(() => fixture.replies.length === 5, "the woken turn to reach the model");
  await until(async () => {
    const entry = (await host.request("runtime/sessions")).sessions.find(item => item.id === sessionId);
    return !entry || entry.turn === "idle";
  }, "the woken turn to end");
});

test("a host whose worker is not running answers rind/tasks/running with nothing and starts no worker; the request takes no parameters", { timeout: 30000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-tasks-running-idle-"));
  const runtime = await startSharedServer({ rindHome: home });
  const host = await connectSharedRuntime({ rindHome: home });
  t.after(async () => {
    host.close();
    await runtime.close();
    await rm(home, { recursive: true, force: true });
  });
  const workerPid = async () => JSON.parse(await readFile(runtime.paths.record, "utf8")).workerPid;

  assert.deepEqual(await host.request("rind/tasks/running"), { tasks: [] });
  assert.equal(await workerPid(), undefined);
  await assert.rejects(host.request("rind/tasks/running", { session_id: "sess_x" }), /takes no parameters/);
  assert.equal(await workerPid(), undefined);
});

test("what a stop is told: no Runtime means nothing can be running, and a Runtime that is up and cannot answer leaves the question open", { timeout: 30000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-tasks-running-unknown-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.deepEqual(await runningBackgroundTasks({ rindHome: home }), { count: 0, unknown: false });
  const stopHost = await unansweringRuntime(home);
  t.after(stopHost);
  assert.deepEqual(await runningBackgroundTasks({ rindHome: home }), { count: 0, unknown: true });
});
