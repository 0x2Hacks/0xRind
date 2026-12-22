import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliHelp } from "../lib/one-shot.js";
import { externalToolsHelp, parseExternalToolsArgs, resolveRuntimeIndex } from "../lib/external-tools-commands.js";

// `rind external-tools check` through the real binary: exit codes, output,
// and the promise that it writes nothing and starts nothing.

const rindBin = fileURLToPath(new URL("../bin/rind.js", import.meta.url));

function rind(home, cwd, ...args) {
  const env = { ...process.env, RIND_HOME: home, NO_COLOR: "1" };
  delete env.RIND_RUNTIME_PATH;
  delete env.RIND_SHARED_HOST_PID;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [rindBin, ...args], { cwd, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}

const service = (name, extra = {}) => ({
  name,
  transport: "stdio",
  command: process.execPath,
  args: [],
  tools: [{ name: `${name}_ping`, description: `${name} ping`, parameters: { type: "object", properties: {}, required: [] } }],
  ...extra,
});

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rind-ext-check-"));
  const home = path.join(root, "home");
  const team = path.join(root, "Team");
  const seat = path.join(team, "agents", "seat");
  fs.mkdirSync(home);
  fs.mkdirSync(seat, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configPath = path.join(team, ".rind", "external-tools.json");
  const writeConfig = (value, file = configPath) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    fs.chmodSync(file, 0o600);
    return file;
  };
  const check = (...args) => rind(home, seat, "external-tools", ...args);
  /** Nothing may exist under the home: no state file, no Runtime, no sessions. */
  const homeEntries = () => (fs.existsSync(home) ? fs.readdirSync(home) : []);
  return { root, home, team, seat, configPath, writeConfig, check, homeEntries };
}

test("external-tools: help is reachable and listed in the top-level help", async t => {
  const env = setup(t);
  const help = await env.check("--help");
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage: rind external-tools check \[dir\] \[--file <path>\]\.\.\. \[--json\]/);
  assert.match(help.stdout, /Exit codes: 0 nothing rejected \| 1 something rejected \| 2 usage error/);
  assert.ok(cliHelp.includes(externalToolsHelp), "rind --help documents the command");
  const listed = await rind(env.home, env.seat, "--help");
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /Usage: rind external-tools check \[dir\]/);

});

test("external-tools check: a rejected team config exits 1 and names file, service and reason", async t => {
  const env = setup(t);
  env.writeConfig({ version: 3, services: [service("alpha")] });
  const text = await env.check();
  assert.equal(text.code, 1, text.stderr);
  assert.match(text.stdout, new RegExp(`External tool config check: ${env.seat}`));
  assert.match(text.stdout, /user config: .*external-tools\.json \(not present\)/);
  assert.match(text.stdout, new RegExp(`  ${env.configPath}: REJECTED`));
  assert.match(text.stdout, /- version must be 1 \(got 3\)  \[file_version\]/);
  assert.match(text.stdout, /Result: 1 rejected, 0 note\(s\) \(exit 1\)/);

  const json = await env.check("--json");
  assert.equal(json.code, 1, json.stderr);
  const result = JSON.parse(json.stdout);
  assert.equal(result.ok, false);
  assert.equal(result.failed, false);
  assert.equal(result.workspaceRoot, env.seat);
  assert.equal(result.userConfigPath, path.join(env.home, "external-tools.json"));
  assert.deepEqual(result.mounted, []);
  assert.deepEqual(result.sources, [env.configPath]);
  assert.deepEqual(
    result.rejected.map(issue => [issue.kind, issue.code, issue.source, issue.expected, issue.actual]),
    [["rejected", "file_version", env.configPath, "version == 1", { kind: "version", value: 3 }]],
  );
  assert.deepEqual(result.notes, []);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(env.homeEntries(), [], "a check leaves nothing under the rind home");
});

test("external-tools check: a healthy config exits 0; a directory-gated service is a note, not a rejection", async t => {
  const env = setup(t);
  env.writeConfig({
    version: 1,
    services: [service("alpha", { instructions: "Use alpha." }), service("gated", { mount: { mode: "always", cwd_prefixes: ["/definitely/elsewhere"] } })],
  });
  const text = await env.check();
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`  ${env.configPath}: ok`));
  assert.match(text.stdout, /note: service "gated" not mounted: workspace does not match mount.cwd_prefixes/);
  assert.match(text.stdout, /mounted: alpha/);
  assert.match(text.stdout, /Result: ok, 1 note\(s\) \(exit 0\)/);

  // the same result through a parent directory, the way a seat inherits it
  const fromTeam = await rind(env.home, env.team, "external-tools", "check", env.seat);
  assert.equal(fromTeam.code, 0, fromTeam.stderr);
  assert.match(fromTeam.stdout, /service "gated" not mounted/);

  // a workspace the gate matches mounts it: no note at all
  env.writeConfig({ version: 1, services: [service("gated", { mount: { mode: "always", cwd_prefixes: [env.team] } })] });
  const matched = await env.check();
  assert.equal(matched.code, 0, matched.stderr);
  assert.match(matched.stdout, /mounted: gated/);
  assert.match(matched.stdout, /Result: ok, 0 note\(s\) \(exit 0\)/);
  assert.deepEqual(env.homeEntries(), []);
});

test("external-tools check: --file checks exactly those files and nothing else", async t => {
  const env = setup(t);
  // a broken team config that --file must not even look at
  env.writeConfig({ version: 9, services: [] });
  const good = env.writeConfig({ version: 1, services: [service("alpha")] }, path.join(env.root, "good.json"));
  const bad = env.writeConfig({ version: 1, services: [service("beta", { tools: [{ name: "beta_ping", description: "y".repeat(600), parameters: { type: "object", properties: {} } }] })] }, path.join(env.root, "bad.json"));
  const mixed = await env.check("--file", good, "--file", bad);
  assert.equal(mixed.code, 1, mixed.stderr);
  assert.match(mixed.stdout, /External tool config check: 2 file\(s\)/);
  assert.match(mixed.stdout, new RegExp(`  ${good}: ok`));
  assert.match(mixed.stdout, new RegExp(`  ${bad}: REJECTED`));
  assert.match(mixed.stdout, /- skipped tool in service "beta": description for "beta_ping" exceeds 500 chars  \[tool_description_too_long\]/);
  assert.ok(!mixed.stdout.includes(env.configPath), "the team config is not read in --file mode");
  assert.ok(!mixed.stdout.includes("version must be 1 (got 9)"));

  const result = JSON.parse((await env.check("--file", bad, "--json")).stdout);
  assert.deepEqual(result.files, [bad]);
  assert.equal(result.workspaceRoot, null);
  assert.equal(result.userConfigPath, null);
  assert.deepEqual(result.sources, [bad]);
  assert.deepEqual(result.rejected.map(issue => issue.actual), [{ kind: "length", value: 600, limit: 500 }, null]);

  const onlyGood = await env.check("--file", good, "--file=" + good);
  assert.equal(onlyGood.code, 0, onlyGood.stderr);
  assert.deepEqual(env.homeEntries(), []);
});

test("external-tools check: a --file that cannot be checked exits 2 and is not a verdict on any config", async t => {
  const env = setup(t);
  const missing = path.join(env.root, "missing.json");
  const directory = path.join(env.root, "directory.json");
  fs.mkdirSync(directory);
  const locked = env.writeConfig({ version: 1, services: [service("alpha")] }, path.join(env.root, "locked.json"));
  fs.chmodSync(locked, 0o000);
  let refused;
  try {
    refused = await env.check("--file", missing, "--file", directory, "--file", locked);
  } finally {
    fs.chmodSync(locked, 0o600);
  }
  assert.equal(refused.code, 2, refused.stdout);
  assert.match(refused.stdout, new RegExp(`  ${missing}: cannot check \\(ENOENT\\)`));
  assert.match(refused.stdout, new RegExp(`  ${directory}: cannot check \\(not a regular file\\)`));
  assert.match(refused.stdout, new RegExp(`  ${locked}: cannot check \\(EACCES\\)`));
  assert.match(refused.stdout, /3 file\(s\) could not be checked \(exit 2\)/);
  const result = JSON.parse((await env.check("--file", missing, "--json")).stdout);
  assert.equal(result.ok, false);
  assert.equal(result.failed, true);
  assert.deepEqual(result.rejected, []);
  assert.deepEqual(result.failures, [{ path: missing, error: "ENOENT" }]);
});

test("external-tools check: --file has no workspace, so a directory-gated service is a note; builtin names are always rejected", async t => {
  const env = setup(t);
  const gated = env.writeConfig({ version: 1, services: [service("gated", { mount: { mode: "always", cwd_prefixes: [env.seat] } })] }, path.join(env.root, "gated.json"));
  const alone = await env.check("--file", gated);
  assert.equal(alone.code, 0, alone.stderr);
  assert.match(alone.stdout, new RegExp(`  ${gated}: ok`));
  assert.match(alone.stdout, /note: service "gated" not mounted: workspace does not match mount\.cwd_prefixes/);
  assert.doesNotMatch(alone.stdout, /\n  mounted: /, "no workspace is involved, so nothing is mounted");
  assert.equal(JSON.parse((await env.check("--file", gated, "--json")).stdout).mounted.length, 0);

  // the same gate in directory mode matches the seat and mounts
  env.writeConfig({ version: 1, services: [service("gated", { mount: { mode: "always", cwd_prefixes: [env.seat] } })] });
  const inSeat = await env.check();
  assert.equal(inSeat.code, 0, inSeat.stderr);
  assert.match(inSeat.stdout, /mounted: gated/);
  assert.doesNotMatch(inSeat.stdout, /not mounted/);

  const collision = env.writeConfig({ version: 1, services: [service("alpha", { tools: [{ name: "bash", description: "x", parameters: { type: "object", properties: {} } }] })] }, path.join(env.root, "collision.json"));
  const refused = await env.check("--file", collision);
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stdout, /- skipped tool in service "alpha": tool name "bash" collides with a builtin tool  \[tool_name_builtin_collision\]/);
  assert.deepEqual(env.homeEntries(), []);
});

test("external-tools check: usage errors exit 2 with the usage text", async t => {
  const env = setup(t);
  for (const [args, reason] of [
    [["--file"], "--file needs a path"],
    [["--file", "--json"], "--file needs a path"],
    [["--file="], "--file needs a path"],
    [["--unknown"], "unknown option --unknown"],
    [["repair"], 'unknown action "repair"'],
    [["check", ".", "extra"], "expected at most one directory"],
    [["check", "/w", "check"], "expected at most one directory"],
  ]) {
    const refused = await env.check(...args);
    assert.equal(refused.code, 2, args.join(" "));
    assert.ok(refused.stderr.startsWith(`${reason}\n`), `${args.join(" ")}: ${refused.stderr.split("\n")[0]}`);
    assert.match(refused.stderr, /Usage: rind external-tools check/, args.join(" "));
    assert.equal(refused.stdout, "", args.join(" "));
  }
  const notADirectory = await env.check("check", path.join(env.root, "nowhere"));
  assert.equal(notADirectory.code, 2);
  assert.match(notADirectory.stderr, /not a directory: .*nowhere/);
  assert.deepEqual(env.homeEntries(), []);
});

test("external-tools check: finds no config without failing, and reports a broken user-level config too", async t => {
  const env = setup(t);
  const empty = await env.check();
  assert.equal(empty.code, 0, empty.stderr);
  assert.match(empty.stdout, /no external tool config found/);

  const userConfig = env.writeConfig({ version: "1", services: [] }, path.join(env.home, "external-tools.json"));
  const broken = await env.check();
  assert.equal(broken.code, 1, broken.stdout);
  assert.match(broken.stdout, new RegExp(`  ${userConfig}: REJECTED`));
  assert.match(broken.stdout, /- version must be 1 \(got string "1"\)  \[file_version\]/);
});

test("parseExternalToolsArgs: shapes", () => {
  assert.deepEqual(parseExternalToolsArgs([]), { action: "check", dir: null, files: [], json: false });
  assert.deepEqual(parseExternalToolsArgs(["check", "/w", "--json"]), { action: "check", dir: "/w", files: [], json: true });
  assert.deepEqual(parseExternalToolsArgs(["--file", "a", "--file=b", "--json"]), { action: "check", dir: null, files: ["a", "b"], json: true });
  assert.equal("error" in parseExternalToolsArgs(["--file", "--json"]), true);
  assert.equal("error" in parseExternalToolsArgs(["-x"]), true);
  assert.equal("error" in parseExternalToolsArgs(["a", "b"]), true);
  assert.equal("error" in parseExternalToolsArgs(["status"]), true);
});

test("resolveRuntimeIndex: prefers an installed JS runtime, falls back to the one next to the package", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rind-ext-check-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packaged = path.join(root, "dist", "cli.js");
  fs.mkdirSync(path.dirname(packaged));
  fs.writeFileSync(path.join(path.dirname(packaged), "index.js"), "");
  assert.equal(
    resolveRuntimeIndex({ runtimePath: packaged }, {}),
    path.join(path.dirname(packaged), "index.js"),
  );
  assert.equal(
    resolveRuntimeIndex({ runtimePath: "/opt/rind-runtime/rind-runtime" }, {}),
    fileURLToPath(new URL("../../runtime/dist/index.js", import.meta.url)),
    "a binary runtime has no index.js: the repository runtime is used",
  );
  assert.equal(resolveRuntimeIndex(null, { RIND_RUNTIME_PATH: packaged }), path.join(path.dirname(packaged), "index.js"));
});

test("external-tools check: a config path that is not a regular file is still named, in either mode", async t => {
  const env = setup(t);
  // <Team>/.rind/external-tools.json is a directory: the loader rejects it, and it is not a "source that was read".
  const asDirectory = path.join(env.team, ".rind", "external-tools.json");
  fs.mkdirSync(asDirectory, { recursive: true });
  const text = await env.check();
  assert.equal(text.code, 1, text.stderr);
  assert.match(text.stdout, new RegExp(`  ${asDirectory}: REJECTED`));
  assert.match(text.stdout, /- not a regular file  \[file_not_regular\]/);
  assert.match(text.stdout, /Result: 1 rejected, 0 note\(s\) \(exit 1\)/);
  const result = JSON.parse((await env.check("--json")).stdout);
  assert.deepEqual([result.rejected.length, result.sources.length, result.rejected[0].code], [1, 0, "file_not_regular"]);
  // with --file it is an input that could not be read, not a verdict
  const named = await env.check("--file", asDirectory);
  assert.equal(named.code, 2, named.stderr);
  assert.ok(named.stdout.includes(`  ${asDirectory}: cannot check (not a regular file)`), named.stdout);
  assert.deepEqual(env.homeEntries(), []);
});
