import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AsyncSemaphore,
  buildFileToolSpecs,
  CancellationTokenSource,
  DefaultToolRegistry,
  FileMutationQueue,
  ProcessSupervisor,
  setRgSpawnerForTest,
  ShellSessionPool,
  ShellTools,
  buildShellToolSpecs,
  TaskJournal,
  ToolOutputStore,
  ToolCallProcessor,
  ToolExecutor,
  ToolResultNormalizer,
  JsonlSessionStore,
  SkillRepository,
  SkillTurnCoordinator,
  installSystemSkills,
} from "../dist/index.js";

test("shell task contracts reject invalid ranges and combinations with actionable errors", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-task-contract-"));
  const shell = new ShellTools(new ToolOutputStore(tmp));
  t.after(async () => { await shell.close(); await rm(tmp, { recursive: true, force: true }); });
  const registry = new DefaultToolRegistry(buildShellToolSpecs(shell, tmp));
  for (const wait_ms of [0, 999, 1.5]) {
    const result = JSON.parse(await registry.callAsync("task_control", { action: "wait", task_id: "missing", wait_ms }));
    assert.equal(result.error_type, "InvalidArguments");
    assert.match(result.error, /1000\.\.300000/);
  }
  // The 5-minute cap, and any integer above it, passes validation end to end: the call proceeds
  // past the range check to the task lookup. Above the cap it runs with the cap (next test).
  for (const wait_ms of [300000, 300001, 600000]) {
    const capped = JSON.parse(await registry.callAsync("task_control", { action: "wait", task_id: "missing", wait_ms }));
    assert.equal(capped.ok, false);
    assert.equal(capped.error_type, "NotFound");
  }
  const waitSchema = registry.schemas.find(tool => tool.function.name === "task_control").function.parameters.properties.wait_ms;
  assert.deepEqual({ type: waitSchema.type, minimum: waitSchema.minimum, maximum: waitSchema.maximum }, { type: "integer", minimum: 1000, maximum: 300000 });
  assert.match(waitSchema.description, /1000\.\.300000/);
  // bash keeps its own 60-second yield cap.
  for (const yield_time_ms of [-1, 1.5]) {
    const result = JSON.parse(await registry.callAsync("bash", { command: "echo never", yield_time_ms }));
    assert.equal(result.error_type, "InvalidArguments");
    assert.match(result.error, /0\.\.60000/);
  }
  const read = JSON.parse(await registry.callAsync("task_control", { action: "read", task_id: "missing", wait_ms: 1000 }));
  assert.match(read.error, /Remove wait_ms/);
  const alias = JSON.parse(await registry.callAsync("task_control", { action: "read", task_id: "missing", start_cursor: "x" }));
  assert.equal(alias.ok, false);
  assert.match(alias.error, /Unknown arguments: start_cursor/);
  assert.equal(JSON.parse(await registry.callAsync("task_control", { action: "list" })).ok, true);
});

test("an integer above the wait cap runs with the cap and the result says so", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-wait-clamp-"));
  const tmpQuick = await mkdtemp(path.join(os.tmpdir(), "rind-wait-clamp-quick-"));
  const shell = new ShellTools(new ToolOutputStore(tmp));
  // A lower cap keeps the hand-off case under two seconds; production stays at 60000.
  const quick = new ShellTools(new ToolOutputStore(tmpQuick), { maxYieldMs: 1200 });
  t.after(async () => {
    await shell.close();
    await quick.close();
    await rm(tmp, { recursive: true, force: true });
    await rm(tmpQuick, { recursive: true, force: true });
  });
  const registry = new DefaultToolRegistry(buildShellToolSpecs(shell, tmp));
  const quickRegistry = new DefaultToolRegistry(buildShellToolSpecs(quick, tmpQuick));
  const normalizer = new ToolResultNormalizer();
  const shown = (raw, toolName) => normalizer.normalize(raw, { toolName, status: "completed" });

  // 1) Finishes inline: the same result as a call that asked for the cap, plus the two facts.
  const clampedRaw = await registry.callAsync("bash", { command: "echo clamp-me", yield_time_ms: 120000 });
  const clamped = JSON.parse(clampedRaw);
  const capped = JSON.parse(await registry.callAsync("bash", { command: "echo clamp-me", yield_time_ms: 60000 }));
  assert.equal(clamped.ok, true);
  assert.deepEqual(
    { status: clamped.data.status, exit_code: clamped.data.exit_code, stdout: clamped.data.stdout, stderr: clamped.data.stderr },
    { status: capped.data.status, exit_code: capped.data.exit_code, stdout: capped.data.stdout, stderr: capped.data.stderr },
  );
  assert.deepEqual([clamped.data.yield_time_ms_requested, clamped.data.yield_time_ms_effective], [120000, 60000]);
  assert.equal("yield_time_ms_requested" in capped.data, false);
  assert.equal(
    (await shown(clampedRaw, "bash")).model_content,
    "clamp-me\n\nyield_time_ms 120000 is above the 60000 maximum; used 60000 instead.",
  );

  // 2) Outlives the cap: hands off when the cap is reached, the note first, "what to do next" last.
  const started = Date.now();
  const handedRaw = await quickRegistry.callAsync("bash", { command: "sleep 4; echo late", yield_time_ms: 120000 });
  const handedAfterMs = Date.now() - started;
  const handed = JSON.parse(handedRaw);
  assert.equal(handed.data.status, "running");
  assert.ok(handedAfterMs >= 1000 && handedAfterMs < 3500, `handed off after ${handedAfterMs} ms`);
  assert.equal(handed.data.yield_time_ms_effective, 1200);
  assert.match(
    (await shown(handedRaw, "bash")).model_content,
    /^yield_time_ms 120000 is above the 1200 maximum; used 1200 instead\.\n\nCommand is still running as task /,
  );
  // The task itself is untouched: it finishes, and a wait asked above its own cap returns it.
  const waitedRaw = await quickRegistry.callAsync("task_control", { action: "wait", task_id: handed.data.task_id, wait_ms: 600000 });
  const waited = JSON.parse(waitedRaw);
  assert.equal(waited.ok, true);
  assert.equal(waited.data.status, "completed");
  assert.deepEqual([waited.data.wait_ms_requested, waited.data.wait_ms_effective], [600000, 300000]);
  assert.equal(
    (await shown(waitedRaw, "task_control")).model_content,
    "late\n\nwait_ms 600000 is above the 300000 maximum; used 300000 instead.",
  );

  // 3) Everything else still fails the range check, with the unchanged text.
  for (const yield_time_ms of [-1, 1.5, "120000"]) {
    const result = JSON.parse(await registry.callAsync("bash", { command: "echo never", yield_time_ms }));
    assert.equal(result.error_type, "InvalidArguments");
    assert.equal(result.error, "yield_time_ms must be an integer in 0..60000.");
  }
  for (const wait_ms of [0, 999, 1.5, "600000"]) {
    const result = JSON.parse(await registry.callAsync("task_control", { action: "wait", task_id: "missing", wait_ms }));
    assert.equal(result.error_type, "InvalidArguments");
    assert.equal(result.error, "wait_ms must be an integer in 1000..300000.");
  }

  // 4) Through the real tool pipeline and JsonlSessionStore: the stored result is ok and carries
  //    the note; the message row stays empty (split persistence).
  const root = await mkdtemp(path.join(os.tmpdir(), "rind-wait-clamp-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = new JsonlSessionStore({ sessionDir: path.join(root, "sessions"), workspaceRoot: root });
  await session.initialize();
  const processor = new ToolCallProcessor({ toolExecutor: new ToolExecutor(registry), toolResultNormalizer: new ToolResultNormalizer() });
  const calls = [{ call_id: "call_clamp", name: "bash", raw_args: JSON.stringify({ command: "echo clamp-me", yield_time_ms: 120000 }) }];
  await session.persistUserInput("Echo");
  await session.persistMessage("assistant", "", { meta: { tool_calls: calls.map(c => ({ id: c.call_id, name: c.name, raw_args: c.raw_args })) } });
  for await (const event of processor.execute(session, calls)) void event;
  const [record] = await session.getToolRecords(["call_clamp"]);
  assert.equal(record.ok, true);
  assert.match(String(record.model_content), /yield_time_ms 120000 is above the 60000 maximum; used 60000 instead\./);
  const stored = record.result.data;
  assert.deepEqual([stored.yield_time_ms_requested, stored.yield_time_ms_effective], [120000, 60000]);
  const sessionsRoot = path.join(root, "sessions");
  const dirs = readdirSync(sessionsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  assert.equal(dirs.length, 1);
  const toolRows = readFileSync(path.join(sessionsRoot, dirs[0], "messages.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(message => message.role === "tool");
  assert.equal(toolRows.length, 1);
  assert.equal(toolRows[0].content, "");
});

test("buildFileToolSpecs supports write_file, read_file, edit_file, glob, grep, and enforces workspace boundary", async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "rind-file-tools-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const registry = new DefaultToolRegistry(
    buildFileToolSpecs({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
    }),
  );

  const writeRes = JSON.parse(
    await registry.callAsync("write_file", {
      path: "src/hello.ts",
      content: "export const a = 1;\nexport const b = 2;\n",
    }),
  );
  assert.equal(writeRes.ok, true);

  const readRes = JSON.parse(
    await registry.callAsync("read_file", {
      path: "src/hello.ts",
      offset: 1,
      limit: 10,
    }),
  );
  assert.equal(readRes.ok, true);
  assert.match(readRes.data, /export const a = 1;/);

  const editRes = JSON.parse(
    await registry.callAsync("edit_file", {
      path: "src/hello.ts",
      old_str: "export const a = 1;",
      new_str: "export const a = 42;",
    }),
  );
  assert.equal(editRes.ok, true);

  const globRes = JSON.parse(
    await registry.callAsync("glob", {
      pattern: "**/*.ts",
    }),
  );
  assert.equal(globRes.ok, true);
  assert.ok(globRes.data.some(m => m.path === "src/hello.ts"));

  const grepRes = JSON.parse(
    await registry.callAsync("grep", {
      pattern: "const a = 42",
    }),
  );
  assert.equal(grepRes.ok, true);
  assert.ok(grepRes.data.some(m => m.file === "src/hello.ts"));

  const outsideRes = JSON.parse(
    await registry.callAsync("read_file", {
      path: "../outside.txt",
    }),
  );
  assert.equal(outsideRes.ok, false);
  assert.equal(outsideRes.error_type, "WorkspaceBoundary");
});

test("ShellTools executes foreground and background bash commands, supports task_control, and blocks dangerous commands", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-shell-tools-"));
  const workspace = path.join(tmp, "work");
  await mkdir(workspace, { recursive: true });
  const shellTools = new ShellTools(new ToolOutputStore(tmp));
  t.after(async () => {
    await shellTools.close();
    await rm(tmp, { recursive: true, force: true });
  });

  const sessionId = "20261029_000002_11223344";

  // 1. Foreground command
  const fg = JSON.parse(
    await shellTools.bash("echo hello-ts-runtime", null, 10000, null, "on_exit", {
      _workspace_root: workspace,
      _session_id: sessionId,
    }),
  );
  assert.equal(fg.ok, true);
  assert.equal(fg.data.status, "completed");
  assert.match(fg.data.stdout, /hello-ts-runtime/);

  // 2. Dangerous command blocked
  const blocked = JSON.parse(
    await shellTools.bash("mkfs.ext4 /dev/sda1", null, 10000, null, "on_exit", {
      _workspace_root: workspace,
      _session_id: sessionId,
    }),
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error_type, "DangerousCommandBlocked");

  // 3. Background handoff via yield_time_ms
  const bg = JSON.parse(
    await shellTools.bash(
      `"${process.execPath}" -e "setTimeout(() => console.log('bg-finished'), 400)"`,
      null,
      50,
      null,
      "on_exit",
      {
        _workspace_root: workspace,
        _session_id: sessionId,
      },
    ),
  );
  assert.equal(bg.ok, true);
  assert.equal(bg.data.status, "running");
  assert.ok(bg.data.task_id);

  const waited = JSON.parse(
    await shellTools.taskControl("wait", bg.data.task_id, null, 3000, 10000, null, {
      _session_id: sessionId,
    }),
  );
  assert.equal(waited.ok, true);
  assert.equal(waited.data.status, "completed");
  assert.match(waited.data.stdout, /bg-finished/);
});

test("SkillRepository discovers project and system skills and SkillTurnCoordinator injects $skill activations", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-skills-"));
  const rindHome = path.join(tmp, "home");
  const workspace = path.join(tmp, "workspace");
  const sessionsDir = path.join(rindHome, "sessions");
  await mkdir(path.join(workspace, ".agents", "skills", "demo-skill"), { recursive: true });
  await writeFile(
    path.join(workspace, ".agents", "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo test skill\n---\nFollow demo skill steps.\n",
  );
  t.after(() => rm(tmp, { recursive: true, force: true }));

  installSystemSkills(rindHome);
  const repo = new SkillRepository(workspace, { rindHome, home: tmp });
  const skills = repo.listSkills();
  assert.ok(skills.some(s => s.name === "demo-skill"));
  assert.ok(skills.some(s => s.name === "skill-creator"));

  const store = new JsonlSessionStore({
    sessionDir: sessionsDir,
    workspaceRoot: workspace,
    model: "deepseek-flash",
    provider: "deepseek",
  });
  await store.initialize();
  const coordinator = new SkillTurnCoordinator(repo, { catalog: true });
  await coordinator.persistUserInput(store, "Please use $demo-skill to solve this");
  const msgs = await store.loadMessages();
  assert.ok(msgs.some(m => String(m.content).includes("Follow demo skill steps.")));
});

test("glob and grep pass bounded --threads 4 to rg and respect Worker toolSemaphore", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-rg-threads-"));
  const workspace = path.join(tmp, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "a.py"), "needle\n");

  const seenCommands = [];
  setRgSpawnerForTest((args, cwd) => {
    seenCommands.push([...args]);
    return spawn("rg", args, {
      ...(cwd ? { cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  });
  t.after(async () => {
    setRgSpawnerForTest(null);
    await rm(tmp, { recursive: true, force: true });
  });

  const workerSemaphore = new AsyncSemaphore(1);
  const registry = new DefaultToolRegistry(
    buildFileToolSpecs({
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      mutationQueue: new FileMutationQueue(workerSemaphore),
    }),
  );

  const globRes = JSON.parse(await registry.callAsync("glob", { pattern: "*.py", path: workspace }));
  assert.equal(globRes.ok, true);
  assert.deepEqual(globRes.data.map(item => item.path), ["a.py"]);

  const grepRes = JSON.parse(await registry.callAsync("grep", { pattern: "needle", path: workspace }));
  assert.equal(grepRes.ok, true);

  assert.equal(seenCommands.length, 2);
  for (const cmd of seenCommands) {
    const idx = cmd.indexOf("--threads");
    assert.notEqual(idx, -1, `Expected --threads in ${JSON.stringify(cmd)}`);
    assert.equal(cmd[idx + 1], "4");
  }

  // Exhaust worker semaphore and verify glob/grep wait on it and cancel cleanly
  assert.equal(await workerSemaphore.tryAcquire(), true);
  const cancelSource = new CancellationTokenSource();
  const pendingGlob = registry.callAsync("glob", {
    pattern: "*.py",
    path: workspace,
    _cancellation_token: cancelSource.token,
  });
  cancelSource.cancel("Worker slot cancelled");
  const cancelledGlob = JSON.parse(await pendingGlob);
  assert.equal(cancelledGlob.ok, false);
  assert.equal(cancelledGlob.error_type, "Cancelled");
  workerSemaphore.release();
});

test("ProcessSupervisor enforces per-session limit (default 64) without global cap", async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rind-sup-limits-"));
  const workspace = path.join(tmp, "work");
  await mkdir(workspace, { recursive: true });

  assert.equal(new ProcessSupervisor().maxTasks, 64);

  const journal = new TaskJournal(path.join(tmp, "sessions"));
  const supervisor = new ProcessSupervisor({ maxTasks: 2, journal });
  const pool = new ShellSessionPool();
  const state = pool.getState("20261031_000001_aaaaaaaa", workspace);

  t.after(async () => {
    await supervisor.close();
    await rm(tmp, { recursive: true, force: true });
  });

  const s1 = "20261031_000001_aaaaaaaa";
  const s2 = "20261031_000002_bbbbbbbb";
  const sleepCmd = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;

  const r1 = await supervisor.run(sleepCmd, state, s1, null, { yieldTimeMs: 20 });
  assert.equal(r1.status, "ok");
  const r2 = await supervisor.run(sleepCmd, state, s1, null, { yieldTimeMs: 20 });
  assert.equal(r2.status, "ok");

  const perSessionExceeded = await supervisor.run("echo hi", state, s1);
  assert.equal(perSessionExceeded.status, "error");
  assert.equal(perSessionExceeded.error_type, "TaskLimitExceeded");
  assert.match(perSessionExceeded.error_msg, /Running task limit reached \(2\)/);

  // Another session s2 is unaffected by s1 saturating its per-session limit
  const r3 = await supervisor.run(sleepCmd, state, s2, null, { yieldTimeMs: 20 });
  assert.equal(r3.status, "ok");
  const s2Ok = await supervisor.run("echo hi", state, s2);
  assert.equal(s2Ok.status, "ok");
  assert.equal(JSON.parse(s2Ok.result_str).data.status, "completed");
});
