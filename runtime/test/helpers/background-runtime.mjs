// A real shared Runtime with a plain conversation whose model does what a test says, and jobs
// that run until the test ends them. For tests of what stops a Runtime, or keeps it up.
import path from "node:path";
import net from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { startSharedServer } from "../../dist/client/shared-server.js";
import { connectSharedRuntime, sharedRuntimePaths } from "../../dist/client/shared-runtime.js";
import { configureFixtureHome, startScriptedFixtureProvider, writeHeldJob } from "./fixture-provider.mjs";

const callsIn = messages =>
  messages.filter(m => m.role === "assistant" && Array.isArray(m.tool_calls)).flatMap(m => m.tool_calls);

// Something listening where the shared Runtime of `home` listens that takes every connection
// and answers nothing properly: a Runtime that is up and cannot say what it is doing. Returns
// what stops it.
export async function unansweringRuntime(home) {
  const paths = sharedRuntimePaths(home);
  await mkdir(paths.directory, { recursive: true });
  await writeFile(paths.token, "unanswering\n", { mode: 0o600 });
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    socket.on("data", () => socket.write("not a message\n"));
  });
  await new Promise(resolve => server.listen(paths.endpoint, resolve));
  return () => new Promise(resolve => server.close(resolve));
}

// A command that runs until the file at `doneFile` exists. Both are written under `home`.
export async function heldJob(home, name) {
  const { script, doneFile } = await writeHeldJob(
    path.join(home, `${name}.mjs`),
    path.join(home, `${name}-done.txt`),
  );
  return { command: `"${process.execPath}" "${script}"`, doneFile };
}

// Waits until `check` holds, 25 ms at a time.
export async function until(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for " + what + ".");
}

// A real shared Runtime in `home`, and a plain conversation whose model makes `calls` in order,
// one per request, then ends its turn. The Runtime, the model and the connection are stopped when
// the test ends. The turn is over when this returns. `server` is passed to the Runtime, for a
// host that should differ from the code the test connects with (runtimePath, say).
export async function runtimeWithToolCalls(t, home, calls, input = "Run the checks.", server = {}) {
  const workspace = path.join(home, "workspace");
  await mkdir(workspace, { recursive: true });
  const fixture = await startScriptedFixtureProvider({
    decide: messages => calls.find(call => !callsIn(messages).some(c => c.id === call.id)) ?? null,
  });
  await configureFixtureHome(home, fixture.baseUrl);
  const runtime = await startSharedServer({ rindHome: home, ...server });
  const host = await connectSharedRuntime({ rindHome: home });
  t.after(async () => {
    host.close();
    await runtime.close().catch(() => {});
    await fixture.close().catch(() => {});
  });
  const sessionId = (await host.request("session/create", { workspace_root: workspace })).session_id;
  await host.request("session/prompt", { session_id: sessionId, input });
  return { host, sessionId, fixture, runtime };
}

// The last record written about `taskId` in the conversation's task journal.
export async function lastTaskRecord(home, sessionId, taskId) {
  const file = path.join(home, "sessions", sessionId, "tasks.jsonl");
  const records = (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  return records.filter(record => record.task_id === taskId).at(-1);
}
