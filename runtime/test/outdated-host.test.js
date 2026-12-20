// A shared Runtime that runs an older build than the code on disk is replaced by the next
// connection that may start a host, once nothing holds it. `busy` does not count a background
// task that no conversation waits on (notify: "manual", a server or a watcher), and replacing the
// host ends those with its worker, so the host is asked first (rind/tasks/running): one that runs
// such a task, or does not say, is kept, and the connection is told what holds it. A connection
// that may not start a host (start: false) reports an outdated one and replaces nothing.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectSharedRuntime, sharedRuntimePaths } from "../dist/client/shared-runtime.js";
import { probeEndpoint } from "../dist/client/endpoint.js";
import { heldJob, lastTaskRecord, runtimeWithToolCalls, unansweringRuntime, until } from "./helpers/background-runtime.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
// What makes a host "older": it fingerprinted a runtimePath of its own (the real worker entry,
// so it still runs) instead of the whole build the code in `repoRoot` computes.
const olderBuild = path.join(repoRoot, "runtime", "dist", "cli.js");

// A real shared Runtime in `home` that runs an older build than `repoRoot`. The conversation's
// model starts one held job in the background and ends its turn.
async function outdatedRuntimeWithJob(t, home, notify) {
  const job = await heldJob(home, "HELD_JOB");
  const { runtime, host, sessionId } = await runtimeWithToolCalls(t, home, [
    { id: "call-job", name: "bash", arguments: { command: job.command, notify, yield_time_ms: 0 } },
  ], "Start the job.", { runtimePath: olderBuild });
  const taskId = (await host.request("rind/task/list", { session_id: sessionId })).tasks[0].task_id;
  return { runtime, host, sessionId, taskId, job };
}

// The conversation's window closes. What is left is a connection that may look at the host
// without a version check of its own, once the host has let the window go.
async function closeWindow(t, home, host) {
  const pid = (await host.request("runtime/info")).pid;
  host.close();
  const probe = await connectSharedRuntime({ rindHome: home, start: false });
  t.after(() => probe.close());
  await until(async () => (await probe.request("runtime/info")).attached === 0, "the window to detach");
  return { pid, probe };
}

const hostLog = runtime => readFile(runtime.paths.log, "utf8");

// Hooks registered with t.after run in the order they were registered. Removing `home` is
// registered twice: first, so that it happens even when the test fails before the Runtime is
// up, and again once everything that writes under `home` has registered its own hook, because
// a worker writes its last task records as it stops.
const removeHome = (t, home) => t.after(() => rm(home, { recursive: true, force: true }));

test("an outdated Runtime that runs a background task nobody waits on is kept, the connection is told why, and it is replaced once the task has ended", { timeout: 120000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-outdated-tasks-"));
  removeHome(t, home);
  const { runtime, host, sessionId, taskId, job } = await outdatedRuntimeWithJob(t, home, "manual");
  removeHome(t, home);
  const { pid, probe } = await closeWindow(t, home, host);

  // The next connection from the new code finds the host outdated, with no turn running, nothing
  // waited on and no window attached; the job is all that is left, and it is not replaced.
  const client = await connectSharedRuntime({ rindHome: home, repoRoot });
  t.after(() => client.close());
  assert.deepEqual(client.stale, { reason: "tasks", pid, busy: 0, attached: 0, tasks: 1, unknown: false });
  assert.equal((await probe.request("runtime/info")).pid, pid, "the same host is kept");
  assert.deepEqual((await probe.request("rind/tasks/running")).tasks.map(task => [task.notify, task.status]), [["manual", "running"]]);
  assert.equal((await lastTaskRecord(home, sessionId, taskId)).status, "running");
  assert.doesNotMatch(await hostLog(runtime), /host stopped/, "nothing was stopped");

  // The job ends. The same connection now replaces the host, as it always did.
  await writeFile(job.doneFile, "done");
  await until(async () => (await probe.request("rind/tasks/running")).tasks.length === 0, "the job to end");
  client.close();
  let next;
  t.after(async () => { await next?.request("runtime/shutdown").catch(() => {}); next?.close(); });
  next = await connectSharedRuntime({ rindHome: home, repoRoot });
  assert.equal(next.stale, undefined);
  assert.notEqual((await next.request("runtime/info")).pid, pid, "a new host runs the new build");
  assert.match(await hostLog(runtime), /host stopped .*reason=shutdown/);
});

test("an outdated Runtime is kept as before while a conversation waits on a task or a window holds a conversation, and the question is not needed", { timeout: 120000 }, async t => {
  for (const [notify, busy, attached] of [["on_exit", 1, 0], ["manual", 0, 1]]) await t.test(notify + (attached ? " with its window open" : ""), async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "rind-outdated-busy-"));
    removeHome(t, home);
    const { runtime, host } = await outdatedRuntimeWithJob(t, home, notify);
    removeHome(t, home);
    const pid = (await host.request("runtime/info")).pid;
    let probe = host;
    if (!attached) probe = (await closeWindow(t, home, host)).probe;
    const client = await connectSharedRuntime({ rindHome: home, repoRoot });
    t.after(() => client.close());
    assert.deepEqual(client.stale, { reason: "busy", pid, busy, attached });
    assert.equal((await probe.request("runtime/info")).pid, pid, "the same host is kept");
    assert.doesNotMatch(await hostLog(runtime), /host stopped/, "nothing was stopped");
  });
});

test("an outdated Runtime that runs nothing is replaced by the next connection, as before", { timeout: 120000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-outdated-free-"));
  removeHome(t, home);
  const { runtime, host } = await runtimeWithToolCalls(t, home, [], "Say hi.", { runtimePath: olderBuild });
  removeHome(t, home);
  const { pid } = await closeWindow(t, home, host);

  let next;
  t.after(async () => { await next?.request("runtime/shutdown").catch(() => {}); next?.close(); });
  next = await connectSharedRuntime({ rindHome: home, repoRoot });
  assert.equal(next.stale, undefined);
  assert.notEqual((await next.request("runtime/info")).pid, pid, "a new host runs the new build");
  assert.match(await hostLog(runtime), /host stopped .*reason=shutdown/);
});

// Something listening where the shared Runtime of `home` listens that answers runtime/info as an
// outdated host with nothing attached, and refuses everything else: what a host from an earlier
// build is to rind/tasks/running, a question it did not know. Says which methods it was asked.
async function outdatedHostWithoutTheQuestion(home) {
  const paths = sharedRuntimePaths(home);
  await mkdir(paths.directory, { recursive: true });
  await writeFile(paths.token, "outdated\n", { mode: 0o600 });
  const asked = [];
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", chunk => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        asked.push(message.method);
        const answer = message.method === "runtime/info"
          ? { id: message.id, result: { buildId: "0f1e2d3c4b5a6978", pid: 424242, startedAt: new Date().toISOString(), busy: 0, attached: 0, observed: false } }
          : { id: message.id, error: { code: "METHOD_NOT_FOUND", message: "Unknown method: " + message.method } };
        socket.write(JSON.stringify(answer) + "\n");
      }
    });
  });
  await new Promise(resolve => server.listen(paths.endpoint, resolve));
  return { asked, close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) };
}

test("an outdated host that does not say what it runs is kept too: it is asked, and nothing is replaced on a guess", { timeout: 30000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-outdated-unknown-"));
  removeHome(t, home);
  const host = await outdatedHostWithoutTheQuestion(home);
  t.after(host.close);
  removeHome(t, home);

  const client = await connectSharedRuntime({ rindHome: home, repoRoot });
  t.after(() => client.close());
  assert.deepEqual(client.stale, { reason: "tasks", pid: 424242, busy: 0, attached: 0, tasks: 0, unknown: true });
  assert.deepEqual(host.asked, ["runtime/info", "rind/tasks/running"], "asked what it runs, never told to stop");
  assert.equal(await probeEndpoint(sharedRuntimePaths(home).endpoint), true, "the host was left alone");
});

test("a connection that may not start a host reports an outdated one and what holds it, and replaces nothing", { timeout: 120000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-outdated-report-"));
  removeHome(t, home);
  const { runtime, host, job } = await outdatedRuntimeWithJob(t, home, "manual");
  removeHome(t, home);
  // A window still holds the conversation.
  const pid = (await host.request("runtime/info")).pid;
  const attached = await connectSharedRuntime({ rindHome: home, repoRoot, start: false });
  t.after(() => attached.close());
  assert.deepEqual(attached.stale, { reason: "busy", pid, busy: 0, attached: 1 });

  // The window closes; the job is all that holds the host.
  attached.close();
  const { probe } = await closeWindow(t, home, host);
  const kept = await connectSharedRuntime({ rindHome: home, repoRoot, start: false });
  t.after(() => kept.close());
  assert.deepEqual(kept.stale, { reason: "tasks", pid, busy: 0, attached: 0, tasks: 1, unknown: false });

  // The job ends: nothing holds the host any more, and this kind of connection still leaves it.
  await writeFile(job.doneFile, "done");
  await until(async () => (await probe.request("rind/tasks/running")).tasks.length === 0, "the job to end");
  const idle = await connectSharedRuntime({ rindHome: home, repoRoot, start: false });
  t.after(() => idle.close());
  assert.deepEqual(idle.stale, { reason: "idle", pid, busy: 0, attached: 0 });
  assert.equal((await probe.request("runtime/info")).pid, pid, "the same host is kept");
  assert.doesNotMatch(await hostLog(runtime), /host stopped/, "nothing was stopped");
});

test("a connection that may not start a host does not take over an endpoint held by a host that does not answer", { timeout: 30000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-outdated-silent-"));
  removeHome(t, home);
  const stopHost = await unansweringRuntime(home);
  t.after(stopHost);
  removeHome(t, home);

  const client = await connectSharedRuntime({ rindHome: home, repoRoot, start: false });
  client.close();
  assert.equal(await probeEndpoint(sharedRuntimePaths(home).endpoint), true, "the host was left alone");
});
