import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `rind external-tools check`: says which external tool config files a session
// would reject, before or without starting one. It only reads: the same
// files, through the same loader and the same reserved-name rule a session
// uses, reached through the runtime's public entry point. It writes nothing
// (no state file) and starts nothing (no Runtime, no management service).

export const externalToolsHelp = [
  "Usage: rind external-tools check [dir] [--file <path>]... [--json]",
  "  check                  validate the external tool config the way a session in <dir> (default: .) loads it:",
  "                           <rind home>/external-tools.json plus every .rind/external-tools.json from <dir> upwards",
  "    --file <path>        validate only this file (repeatable); no other config and no parent directory is read",
  "    --json               print the structured result",
  "  Exit codes: 0 nothing rejected | 1 something rejected | 2 usage error, or a --file that could not be read",
  "  A service gated by mount.cwd_prefixes is a note (no workspace matches it, or with --file there is none).",
  "  Nothing is written and nothing is started.",
].join("\n");

/**
 * `rind external-tools check [dir] [--file <path>]... [--json]`. With
 * `--file`, only those files are checked; otherwise `<dir>` (default `.`).
 */
export function parseExternalToolsArgs(args) {
  const positional = [];
  const files = [];
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--file" || arg === "--file=") {
      const value = args[index + 1];
      if (arg === "--file=" || value === undefined || value.startsWith("--")) {
        return { error: "--file needs a path" };
      }
      files.push(value);
      index += 1;
    } else if (arg.startsWith("--file=")) {
      files.push(arg.slice("--file=".length));
    } else if (arg.startsWith("-") && arg !== "-") {
      return { error: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  const [action, dir, extra] = positional;
  if (extra !== undefined) return { error: "expected at most one directory" };
  if (action !== undefined && action !== "check") {
    return { error: `unknown action "${action}"` };
  }
  return { action: "check", dir: dir ?? null, files, json };
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * The runtime's public entry point (`dist/index.js`). An installed runtime
 * that is a JS bundle is preferred; otherwise the runtime next to this
 * package, like the other commands that reach into `runtime/dist`.
 */
export function resolveRuntimeIndex(launch, env = process.env) {
  const candidates = [];
  const runtimePath = String(launch?.runtimePath || env.RIND_RUNTIME_PATH || "").trim();
  if (/\.(?:c|m)?js$/i.test(runtimePath)) candidates.push(path.join(path.dirname(runtimePath), "index.js"));
  candidates.push(path.resolve(moduleDir, "..", "..", "runtime/dist/index.js"));
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

/** The stderr line without its `[external-tools]` prefix and, under a file heading, without the path too. */
function reasonOf(issue) {
  const filePrefix = `[external-tools] skipped config ${issue.source}: `;
  if (issue.source && issue.message.startsWith(filePrefix)) return issue.message.slice(filePrefix.length);
  return issue.message.replace(/^\[external-tools\] /, "");
}

function renderText(result) {
  const lines = [];
  if (result.files) {
    lines.push(`External tool config check: ${result.files.length} file(s)`);
  } else {
    lines.push(`External tool config check: ${result.workspaceRoot}`);
    const userPresent = result.sources.includes(result.userConfigPath);
    lines.push(`  user config: ${result.userConfigPath}${userPresent ? "" : " (not present)"}`);
  }
  const bySource = new Map();
  let unplaced = 0;
  for (const issue of result.issues) {
    if (!issue.source) {
      unplaced += 1;
      continue;
    }
    const list = bySource.get(issue.source);
    if (list) list.push(issue);
    else bySource.set(issue.source, [issue]);
  }
  // The files that were read, then any path an issue names that is not a file
  // (a config path that is a directory, say): its rejection must still show.
  const headings = [...result.sources];
  for (const issue of result.issues) {
    if (issue.source && !headings.includes(issue.source)) headings.push(issue.source);
  }
  for (const source of headings) {
    const issues = bySource.get(source) ?? [];
    const rejected = issues.filter(issue => issue.kind === "rejected");
    lines.push(`  ${source}: ${rejected.length > 0 ? "REJECTED" : "ok"}`);
    for (const issue of rejected) lines.push(`    - ${reasonOf(issue)}  [${issue.code}]`);
    for (const issue of issues.filter(item => item.kind === "note")) lines.push(`    note: ${reasonOf(issue)}`);
  }
  for (const issue of result.issues.filter(item => !item.source)) lines.push(`  note: ${reasonOf(issue)}`);
  for (const failure of result.failures) lines.push(`  ${failure.path}: cannot check (${failure.error})`);
  if (result.mounted.length > 0) lines.push(`  mounted: ${result.mounted.join(", ")}`);
  if (headings.length === 0 && !result.failed) lines.push("  no external tool config found");

  const notes = result.notes.length + unplaced;
  const summary = `${result.rejected.length} rejected, ${notes} note(s)`;
  if (result.failed) lines.push(`Result: ${summary}; ${result.failures.length} file(s) could not be checked (exit 2)`);
  else if (result.rejected.length > 0) lines.push(`Result: ${summary} (exit 1)`);
  else lines.push(`Result: ok, ${notes} note(s) (exit 0)`);
  return lines.join("\n");
}

/** Returns the exit code: 0 nothing rejected, 1 something rejected, 2 usage or unreadable input. */
export async function runExternalToolsCommand(args, launch, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const cwd = io.cwd ?? process.cwd();
  const parsed = parseExternalToolsArgs(args);
  if ("error" in parsed) {
    stderr.write(`${parsed.error}\n${externalToolsHelp}\n`);
    return 2;
  }
  let workspaceRoot = null;
  if (parsed.files.length === 0) {
    workspaceRoot = path.resolve(cwd, parsed.dir ?? ".");
    try {
      if (!statSync(workspaceRoot).isDirectory()) throw new Error("not a directory");
    } catch {
      stderr.write(`not a directory: ${workspaceRoot}\n${externalToolsHelp}\n`);
      return 2;
    }
  }
  const runtimeIndex = resolveRuntimeIndex(launch);
  if (!runtimeIndex) {
    stderr.write("The runtime's JavaScript entry point (runtime/dist/index.js) was not found; this installation cannot run external-tools check.\n");
    return 2;
  }
  // The whole runtime module graph loads here, inside this command only.
  const { checkExternalToolConfig } = await import(pathToFileURL(runtimeIndex).href);
  let result;
  try {
    result = checkExternalToolConfig(
      parsed.files.length > 0
        ? { files: parsed.files }
        : { workspaceRoot },
    );
  } catch (error) {
    stderr.write(`external-tools check failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  stdout.write(parsed.json ? `${JSON.stringify(result)}\n` : `${renderText(result)}\n`);
  if (result.failed) return 2;
  return result.rejected.length > 0 ? 1 : 0;
}
