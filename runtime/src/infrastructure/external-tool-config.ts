import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILTIN_TOOL_NAMES, ExternalTool, HostToolDeclaration, parseLoopbackBaseUrl } from "./tools/control-tools.js";
import type { ToolParametersSchema } from "./tools/registry.js";
import { resolveRindHome } from "./paths.js";
import { issueTypeName, safeIssueIdentifier } from "../domain/external-tools.js";
import type {
  ExternalToolIssue,
  ExternalToolIssueActual,
  ExternalToolIssueKind,
} from "../domain/external-tools.js";

/**
 * Multi-slot ExternalTool configuration loader (phase 1, Rind core).
 *
 * Reads an ordered list of user-configured external tool services from
 * `~/.rind/external-tools.json` plus every `.rind/external-tools.json` found
 * walking from the workspace root up to the filesystem root (team-repo layouts
 * like `<Team>/.rind/` inherited by `<Team>/agents/<seat>` workspaces).
 * Layers merge outer -> inner with innermost-wins whole-slot replacement;
 * `mount.cwd_prefixes` gates each service against the session workspace at
 * every layer. The main agent-management slot is untouched: this module only
 * produces the extra slots (`extra[]`), and every failure degrades to a
 * warning — a broken config file must never block session startup.
 *
 * The loader is a pure function of its arguments and the config files: it
 * reads, never writes, and never logs. Every problem it finds becomes one
 * ordered `issues[]` entry (kind "rejected" or "note"); `warnings` is exactly
 * `issues.map(issue => issue.message)`, so stderr, the per-source state file
 * and `rind external-tools check` can never disagree.
 */

export const EXTERNAL_TOOLS_CONFIG_FILENAME = "external-tools.json";

/** Ancestor discovery stops after this many parent directories (loop guard). */
const MAX_ANCESTOR_DEPTH = 64;

const SERVICE_NAME_RE = /^[a-z][a-z0-9_-]{0,15}$/;
const MAX_SLOTS = 8;
const MAX_TOOLS_PER_SLOT = 16;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_INSTRUCTIONS_CHARS = 2000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const MAX_TOOL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES_CAP = 1024 * 1024;

export interface LoadedExternalToolConfig {
  slots: ExternalTool[];
  /**
   * Every issue as one stderr line, in issue order. Structurally
   * `issues.map(issue => issue.message)`.
   */
  warnings: string[];
  /** Every rejected and note item of this load, in the order it was found. */
  issues: ExternalToolIssue[];
  /** `issues` where `kind === "rejected"`: config that did not take effect. */
  rejected: ExternalToolIssue[];
  /** `issues` where `kind === "note"`: expected behaviour, not a failure. */
  notes: ExternalToolIssue[];
  /**
   * Every config file that exists and was consulted, in read order (user
   * config first, then ancestors outer -> inner). What a session re-stats to
   * notice a later edit of an already-rejected config.
   */
  sources: string[];
  /** `sources` as they were when read: what a re-check compares against. */
  sourceStamps: Record<string, ExternalToolSourceStamp>;
}

/** Identity of a config file between two reads (mtime and ctime catch edits and chmod). */
export interface ExternalToolSourceStamp {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

interface ParsedService {
  name: string;
  /** Config file this service was declared in. */
  source: string;
  tool: ExternalTool;
  mount: { mode: "always" | "project"; cwdPrefixes: readonly string[] };
}

interface IssueInput {
  code: string;
  source: string;
  expected: string;
  message: string;
  kind?: ExternalToolIssueKind;
  service?: string | null;
  tool?: string | null;
  actual?: ExternalToolIssueActual | null;
}

function record(issues: ExternalToolIssue[], input: IssueInput): void {
  issues.push({
    kind: input.kind ?? "rejected",
    code: input.code,
    source: input.source,
    service: input.service ?? null,
    tool: input.tool ?? null,
    expected: input.expected,
    actual: input.actual ?? null,
    message: input.message,
  });
}

/**
 * A whole service (or every tool in it) was skipped. `shown` is the name as
 * stderr has always printed it; the structured `service` field only carries a
 * name that passed its own format check.
 */
function skipService(
  issues: ExternalToolIssue[],
  input: Omit<IssueInput, "message" | "service" | "kind"> & {
    service: string | null;
    shown?: string;
    reason: string;
  },
): void {
  const { reason, shown, ...rest } = input;
  record(issues, {
    ...rest,
    service: input.service,
    message: `[external-tools] skipped service "${shown ?? input.service ?? "?"}": ${reason}`,
  });
}

/** The config file itself is unusable; nothing in it is loaded. */
function skipConfig(
  issues: ExternalToolIssue[],
  input: Omit<IssueInput, "message" | "service" | "tool" | "kind"> & { reason: string },
): void {
  const { reason, ...rest } = input;
  record(issues, {
    ...rest,
    message: `[external-tools] skipped config ${input.source}: ${reason}`,
  });
}

function expandEnvRefs(value: string): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_match, name: string, fallback: string | undefined) => {
      // bash ${VAR:-default} semantics: unset or empty falls back.
      const current = process.env[name];
      return current !== undefined && current !== "" ? current : (fallback ?? "");
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function typeActual(value: unknown): ExternalToolIssueActual {
  return { kind: "type", value: issueTypeName(value) };
}

/**
 * `version must be 1 (got 5)`: a number is reported as-is; a short plain
 * string is quoted; anything else is reported by type only.
 */
function describeVersion(value: unknown): { text: string; actual: ExternalToolIssueActual } {
  if (typeof value === "number") return { text: String(value), actual: { kind: "version", value } };
  const type = issueTypeName(value);
  const identifier = safeIssueIdentifier(value);
  if (identifier !== null) {
    return { text: `${type} "${identifier}"`, actual: { kind: "identifier", value: identifier } };
  }
  return { text: type, actual: { kind: "type", value: type } };
}

type ConfigFileErrorKind = "not_regular" | "world_writable" | "unreadable";

interface ConfigFileError {
  kind: ConfigFileErrorKind;
  /** The stderr text, unchanged from before this was structured. */
  message: string;
  /** `EACCES`-style code, or the error class name when there is no code. */
  code: string | null;
}

interface RawConfigFile {
  /** True only for an existing regular file (what `sources` tracks). */
  isFile: boolean;
  stamp: ExternalToolSourceStamp | null;
  raw: string | null;
  error: ConfigFileError | null;
}

function readFileIfPresent(file: string): RawConfigFile {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { isFile: false, stamp: null, raw: null, error: null };
  }
  if (!stat.isFile()) {
    return {
      isFile: false,
      stamp: null,
      raw: null,
      error: { kind: "not_regular", message: "not a regular file", code: null },
    };
  }
  const stamp: ExternalToolSourceStamp = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
  // The config may carry secrets via env references; refuse world-writable files.
  if (stat.mode & 0o002) {
    return {
      isFile: true,
      stamp,
      raw: null,
      error: {
        kind: "world_writable",
        message: "config file must not be other-writable (chmod 600)",
        code: null,
      },
    };
  }
  try {
    return { isFile: true, stamp, raw: fs.readFileSync(file, "utf8"), error: null };
  } catch (exc) {
    const error = exc as NodeJS.ErrnoException;
    return {
      isFile: true,
      stamp,
      raw: null,
      error: {
        kind: "unreadable",
        message: error.message || String(exc),
        code: safeIssueIdentifier(error.code) ?? safeIssueIdentifier(error.name),
      },
    };
  }
}

function recordConfigFileError(issues: ExternalToolIssue[], file: string, error: ConfigFileError): void {
  const code = `file_${error.kind}`;
  const expected =
    error.kind === "not_regular"
      ? "config path is a regular file"
      : error.kind === "world_writable"
        ? "config file has no other-write bit (chmod 600)"
        : "config file is readable";
  const actual: ExternalToolIssueActual | null =
    error.kind === "unreadable" && error.code ? { kind: "error", value: error.code } : null;
  skipConfig(issues, { code, source: file, expected, actual, reason: error.message });
}

/**
 * Read and parse one config file, recording a file-level issue when it is
 * unusable. Returns `null` when there is nothing to parse, exactly like a
 * missing file.
 */
function readConfigValue(
  file: string,
  issues: ExternalToolIssue[],
  sources: string[],
  sourceStamps: Record<string, ExternalToolSourceStamp>,
): unknown {
  const config = readFileIfPresent(file);
  if (!config.isFile) {
    if (config.error) recordConfigFileError(issues, file, config.error);
    return null;
  }
  sources.push(file);
  sourceStamps[file] = config.stamp!;
  if (config.error) {
    recordConfigFileError(issues, file, config.error);
    return null;
  }
  try {
    return JSON.parse(config.raw!);
  } catch (exc) {
    // V8's message carries a position, never the document; `actual` still
    // only gets the error class name, because the message format varies by
    // Node version.
    const error = exc as Error;
    skipConfig(issues, {
      code: "file_unparseable",
      source: file,
      expected: "config file parses as JSON",
      actual: { kind: "error", value: safeIssueIdentifier(error.name) ?? "Error" },
      reason: error.message,
    });
    return null;
  }
}

function parseServices(
  value: unknown,
  source: string,
  builtinToolNames: ReadonlySet<string>,
  reservedToolNames: ReadonlySet<string>,
  issues: ExternalToolIssue[],
): ParsedService[] {
  if (value === null) return [];
  if (!isRecord(value)) {
    skipConfig(issues, {
      code: "file_not_object",
      source,
      expected: "top-level value is a JSON object",
      actual: typeActual(value),
      reason: `config must be a JSON object (got ${issueTypeName(value)})`,
    });
    return [];
  }
  if (value.version !== 1) {
    const found = describeVersion(value.version);
    skipConfig(issues, {
      code: "file_version",
      source,
      expected: "version == 1",
      actual: found.actual,
      reason: `version must be 1 (got ${found.text})`,
    });
    return [];
  }
  if (!Array.isArray(value.services)) {
    skipConfig(issues, {
      code: "file_services_not_array",
      source,
      expected: "services is an array",
      actual: typeActual(value.services),
      reason: `services must be an array (got ${issueTypeName(value.services)})`,
    });
    return [];
  }
  const seenInFile = new Set<string>();
  const parsed: ParsedService[] = [];
  for (const entry of value.services) {
    const service = parseService(entry, source, builtinToolNames, reservedToolNames, seenInFile, issues);
    if (service) parsed.push(service);
  }
  return parsed;
}

function parseService(
  entry: unknown,
  source: string,
  builtinToolNames: ReadonlySet<string>,
  reservedToolNames: ReadonlySet<string>,
  seenInFile: Set<string>,
  issues: ExternalToolIssue[],
): ParsedService | null {
  if (!isRecord(entry)) {
    record(issues, {
      code: "service_not_object",
      source,
      expected: "service entry is an object",
      actual: typeActual(entry),
      message: `[external-tools] skipped a service in ${source}: entry must be an object`,
    });
    return null;
  }
  const name = asString(entry.name);
  // The service name is only trustworthy (and only safe to carry) once it has
  // passed its own format check.
  const knownName = name !== null && SERVICE_NAME_RE.test(name) ? name : null;
  const fail = (
    code: string,
    expected: string,
    reason: string,
    actual: ExternalToolIssueActual | null = null,
  ): null => {
    skipService(issues, { code, source, service: knownName, shown: name ?? "?", expected, actual, reason });
    return null;
  };
  if (!name || !SERVICE_NAME_RE.test(name)) {
    return fail("service_name_invalid", "name matches ^[a-z][a-z0-9_-]{0,15}$", "name must match ^[a-z][a-z0-9_-]{0,15}$");
  }
  // Reserve the name immediately: an earlier same-name service that later fails
  // validation still shadows this one (fail-closed on ambiguous config).
  if (seenInFile.has(name)) {
    return fail(
      "service_name_duplicate",
      "service names are unique within one file",
      `duplicate service name "${name}"`,
      { kind: "identifier", value: name },
    );
  }
  seenInFile.add(name);
  if (entry.skill_files !== undefined) {
    return fail(
      "service_field_reserved",
      "service entries have no skill_files (main slot only)",
      "skill_files is reserved for the main slot",
      { kind: "identifier", value: "skill_files" },
    );
  }
  if (entry.lifecycle !== undefined) {
    return fail(
      "service_field_reserved",
      "service entries have no lifecycle (main slot only)",
      "lifecycle is reserved for the main slot",
      { kind: "identifier", value: "lifecycle" },
    );
  }

  const transport = entry.transport === undefined ? "stdio" : asString(entry.transport);
  if (transport !== "stdio" && transport !== "http") {
    return fail(
      "service_transport_invalid",
      'transport is "stdio" or "http"',
      'transport must be "stdio" or "http"',
      typeActual(entry.transport),
    );
  }

  const timeoutMsRaw = entry.timeout_ms === undefined ? DEFAULT_TOOL_TIMEOUT_MS : entry.timeout_ms;
  if (typeof timeoutMsRaw !== "number" || !Number.isFinite(timeoutMsRaw) || timeoutMsRaw < 1) {
    return fail(
      "service_timeout_invalid",
      "timeout_ms is a positive number",
      "timeout_ms must be a positive number",
      typeActual(entry.timeout_ms),
    );
  }
  const timeoutMs = Math.min(Math.round(timeoutMsRaw), MAX_TOOL_TIMEOUT_MS);

  const maxBytesRaw = entry.max_response_bytes === undefined ? DEFAULT_MAX_RESPONSE_BYTES : entry.max_response_bytes;
  if (typeof maxBytesRaw !== "number" || !Number.isFinite(maxBytesRaw) || maxBytesRaw < 1024) {
    return fail(
      "service_max_response_bytes_invalid",
      "max_response_bytes is a number >= 1024",
      "max_response_bytes must be a number >= 1024",
      typeActual(entry.max_response_bytes),
    );
  }
  const maxResponseBytes = Math.min(Math.round(maxBytesRaw), MAX_RESPONSE_BYTES_CAP);

  const instructions = expandEnvRefs(asString(entry.instructions) ?? "");
  if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
    // Length only: the instructions text is never echoed.
    return fail(
      "service_instructions_too_long",
      `instructions <= ${MAX_INSTRUCTIONS_CHARS} chars`,
      `instructions exceed ${MAX_INSTRUCTIONS_CHARS} chars`,
      { kind: "length", value: instructions.length, limit: MAX_INSTRUCTIONS_CHARS },
    );
  }

  // Tools
  const rawTools = entry.tools;
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    return fail(
      "service_tools_invalid",
      "tools is a non-empty array",
      "tools must be a non-empty array",
      typeActual(rawTools),
    );
  }
  if (rawTools.length > MAX_TOOLS_PER_SLOT) {
    return fail(
      "service_too_many_tools",
      `tools.length <= ${MAX_TOOLS_PER_SLOT}`,
      `more than ${MAX_TOOLS_PER_SLOT} tool declarations`,
      { kind: "length", value: rawTools.length, limit: MAX_TOOLS_PER_SLOT },
    );
  }
  const declarations: HostToolDeclaration[] = [];
  const seenToolNames = new Set<string>();
  for (const rawTool of rawTools) {
    const tool = parseToolDeclaration(rawTool, name, source, builtinToolNames, reservedToolNames, seenToolNames, issues);
    if (tool) declarations.push(tool);
  }
  if (declarations.length === 0) {
    return fail("service_no_valid_tools", "at least one tool declaration is valid", "no valid tool declarations");
  }

  let tool: ExternalTool;
  if (transport === "http") {
    const baseUrlRaw = expandEnvRefs(asString(entry.base_url) ?? "");
    const baseUrl = parseLoopbackBaseUrl(baseUrlRaw);
    if (!baseUrl) {
      return fail(
        "service_base_url_invalid",
        "base_url is a loopback http(s) URL",
        "base_url must be a loopback http(s) URL (127.0.0.1/localhost/[::1])",
      );
    }
    const authEnv = entry.auth_env === undefined ? null : asString(entry.auth_env);
    if (authEnv !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(authEnv)) {
      return fail("service_auth_env_invalid", "auth_env matches ^[A-Za-z_][A-Za-z0-9_]*$", "auth_env must be an env var name");
    }
    tool = new ExternalTool({
      transport: "http",
      serviceName: name,
      baseUrl: baseUrlRaw.replace(/\/+$/, ""),
      authEnv,
      timeoutMs,
      maxResponseBytes,
      command: "",
      args: [],
      env: {},
      tools: declarations,
      instructions,
    });
  } else {
    const command = expandEnvRefs(asString(entry.command) ?? "");
    if (!path.isAbsolute(command)) {
      return fail(
        "service_command_invalid",
        "command is an absolute path",
        "command must be an absolute path",
      );
    }
    const rawArgs = entry.args === undefined ? [] : entry.args;
    if (!Array.isArray(rawArgs) || !rawArgs.every(a => typeof a === "string")) {
      return fail("service_args_invalid", "args is an array of strings", "args must be an array of strings", typeActual(rawArgs));
    }
    const rawEnv = entry.env === undefined ? {} : entry.env;
    if (!isRecord(rawEnv) || !Object.entries(rawEnv).every(([k, v]) => typeof k === "string" && typeof v === "string")) {
      return fail(
        "service_env_invalid",
        "env maps string names to string values",
        "env must map string names to string values",
        typeActual(rawEnv),
      );
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) env[k] = expandEnvRefs(v as string);
    tool = new ExternalTool({
      transport: "stdio",
      serviceName: name,
      timeoutMs,
      maxResponseBytes,
      command,
      args: rawArgs as string[],
      env,
      tools: declarations,
      instructions,
    });
  }

  const mountRaw = entry.mount === undefined ? { mode: "always" } : entry.mount;
  if (!isRecord(mountRaw)) {
    return fail("service_mount_invalid", "mount is an object", "mount must be an object", typeActual(mountRaw));
  }
  const mode = mountRaw.mode === undefined ? "always" : asString(mountRaw.mode);
  const cwdPrefixesRaw = mountRaw.cwd_prefixes === undefined ? [] : mountRaw.cwd_prefixes;
  if (!Array.isArray(cwdPrefixesRaw) || !cwdPrefixesRaw.every(p => typeof p === "string")) {
    return fail(
      "service_mount_cwd_prefixes_invalid",
      "mount.cwd_prefixes is an array of strings",
      "mount.cwd_prefixes must be an array of strings",
      typeActual(cwdPrefixesRaw),
    );
  }
  if (mode !== "always" && mode !== "project" && mode !== "*") {
    return fail(
      "service_mount_mode_invalid",
      'mount.mode is "always", "project", or "*"',
      'mount.mode must be "always", "project", or "*"',
      typeActual(mountRaw.mode),
    );
  }
  return {
    name,
    source,
    tool,
    mount: { mode: mode === "*" ? "always" : (mode as "always" | "project"), cwdPrefixes: cwdPrefixesRaw as string[] },
  };
}

function parseToolDeclaration(
  rawTool: unknown,
  serviceName: string,
  source: string,
  builtinToolNames: ReadonlySet<string>,
  reservedToolNames: ReadonlySet<string>,
  seenToolNames: Set<string>,
  issues: ExternalToolIssue[],
): HostToolDeclaration | null {
  const drop = (
    code: string,
    expected: string,
    reason: string,
    actual: ExternalToolIssueActual | null = null,
    toolName: string | null = null,
  ): null => {
    record(issues, {
      code,
      source,
      service: serviceName,
      // A name that is not a short plain identifier is not carried.
      tool: toolName !== null ? safeIssueIdentifier(toolName) : null,
      expected,
      actual,
      message: `[external-tools] skipped tool in service "${serviceName}": ${reason}`,
    });
    return null;
  };
  if (!isRecord(rawTool) || typeof rawTool.name !== "string" || typeof rawTool.description !== "string") {
    return drop("tool_shape_invalid", "tool has a string name and a description", "each tool needs a name and a description");
  }
  const toolName = rawTool.name;
  if (builtinToolNames.has(toolName)) {
    return drop(
      "tool_name_builtin_collision",
      "tool name is not a builtin tool name",
      `tool name "${toolName}" collides with a builtin tool`,
      null,
      toolName,
    );
  }
  if (reservedToolNames.has(toolName)) {
    return drop(
      "tool_name_reserved_collision",
      "tool name is not a reserved main-slot tool name",
      `tool name "${toolName}" collides with a reserved main-slot tool`,
      null,
      toolName,
    );
  }
  if (!new RegExp(`^${serviceName}_[a-z][a-z0-9_]*$`).test(toolName)) {
    return drop(
      "tool_name_prefix_mismatch",
      `tool name is prefixed "${serviceName}_"`,
      `tool name "${toolName}" must be prefixed "${serviceName}_"`,
      null,
      toolName,
    );
  }
  if (seenToolNames.has(toolName)) {
    return drop(
      "tool_name_duplicate",
      "tool names are unique within one service",
      `duplicate tool name "${toolName}"`,
      null,
      toolName,
    );
  }
  if (rawTool.description.length > MAX_DESCRIPTION_CHARS) {
    // Length only: the description text is never echoed.
    return drop(
      "tool_description_too_long",
      `description <= ${MAX_DESCRIPTION_CHARS} chars`,
      `description for "${toolName}" exceeds ${MAX_DESCRIPTION_CHARS} chars`,
      { kind: "length", value: rawTool.description.length, limit: MAX_DESCRIPTION_CHARS },
      toolName,
    );
  }
  const parameters = rawTool.parameters;
  if (
    !isRecord(parameters) ||
    parameters.type !== "object" ||
    !isRecord(parameters.properties)
  ) {
    return drop(
      "tool_parameters_invalid",
      "parameters is an object schema with properties",
      `tool "${toolName}" needs an object parameter schema with properties`,
      null,
      toolName,
    );
  }
  seenToolNames.add(toolName);
  return {
    name: toolName,
    description: rawTool.description,
    parameters: {
      ...(parameters as unknown as ToolParametersSchema),
      required: Array.isArray(parameters.required) ? (parameters.required as string[]) : [],
    },
  };
}

function matchesWorkspace(mount: { mode: string; cwdPrefixes: readonly string[] }, workspaceRoot: string): boolean {
  if (mount.cwdPrefixes.length === 0) return true;
  const normalizedRoot = normalizeForPrefix(workspaceRoot);
  return mount.cwdPrefixes.some(prefix => {
    const normPrefix = normalizeForPrefix(prefix);
    // The filesystem root prefix ("/") matches every workspace.
    if (normPrefix === path.parse(normPrefix).root) return true;
    // Path-segment boundary: "/foo" must match "/foo" and "/foo/bar" but never
    // the sibling directory "/foo2".
    return normalizedRoot === normPrefix || normalizedRoot.startsWith(normPrefix + path.sep);
  });
}

/**
 * Project-level `.rind/external-tools.json` ancestor discovery.
 *
 * Walks from `workspaceRoot` up to the filesystem root and returns the paths
 * of every existing `<dir>/.rind/external-tools.json`, ordered outer -> inner
 * (parent first, workspaceRoot itself last) so callers can merge with
 * innermost-wins semantics. Skipped layers:
 *  - any file that resolves to the same canonical path as `userConfigPath`
 *    (already loaded as the user-level slot), and
 *  - `<os.homedir()>/.rind/external-tools.json`, the user-level territory:
 *    even when `userConfigPath` is null (tests, custom config paths) the real
 *    home config must never leak into project-level discovery.
 *
 * Symlinks are resolved once via realpathSync so the parent chain is linear;
 * the depth cap is a second guard against pathological layouts.
 */
function discoverAncestorConfigPaths(
  workspaceRoot: string,
  userConfigPath: string | null,
  issues: ExternalToolIssue[],
): string[] {
  let current: string;
  try {
    current = fs.realpathSync(workspaceRoot);
  } catch {
    // Draft sessions may point at a not-yet-created workspace; walk lexically.
    current = path.resolve(workspaceRoot);
  }
  const skip = new Set<string>();
  const reserve = (raw: string | null): void => {
    if (!raw) return;
    skip.add(path.resolve(raw));
    try {
      skip.add(fs.realpathSync(raw));
    } catch {}
  };
  reserve(userConfigPath);
  try {
    reserve(path.join(os.homedir(), ".rind", EXTERNAL_TOOLS_CONFIG_FILENAME));
  } catch {}

  const found: string[] = [];
  let depth = 0;
  while (true) {
    if (++depth > MAX_ANCESTOR_DEPTH) {
      record(issues, {
        kind: "note",
        code: "ancestor_depth_cap",
        source: "",
        expected: `workspace is fewer than ${MAX_ANCESTOR_DEPTH} levels below the filesystem root`,
        message: `[external-tools] ancestor discovery stopped after ${MAX_ANCESTOR_DEPTH} levels at ${current}`,
      });
      break;
    }
    const candidate = path.join(current, ".rind", EXTERNAL_TOOLS_CONFIG_FILENAME);
    try {
      fs.statSync(candidate);
      let canonical: string = candidate;
      try {
        canonical = fs.realpathSync(candidate);
      } catch {}
      if (!skip.has(candidate) && !skip.has(canonical)) found.push(candidate);
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  found.reverse();
  return found;
}

function normalizeForPrefix(p: string): string {
  const resolved = path.resolve(p);
  return resolved === path.parse(resolved).root ? resolved : resolved.replace(/[\\/]+$/, "");
}

/**
 * Load the extra tool slots for a session workspace.
 *
 * @param options.userConfigPath user-level config file (usually
 *   `<rind-home>/external-tools.json`); may point at a missing file.
 * @param options.workspaceRoot the session workspace used for project-level
 *   config discovery and `mount.cwd_prefixes` filtering.
 * @param options.builtinToolNames names that config slots must never collide
 *   with (protects the builtin catalog and refreshSystemPrompt flags).
 * @param options.reservedToolNames additional reserved names, typically the
 *   main-slot tool declarations (e.g. the agent-management bridge's
 *   `agent_management`); colliding tools are dropped with a warning so a
 *   duplicate never reaches the registry (which throws on duplicates).
 */
export function loadExternalToolConfigSlots(options: {
  userConfigPath: string | null;
  workspaceRoot: string | null;
  builtinToolNames: ReadonlySet<string>;
  reservedToolNames?: ReadonlySet<string>;
}): LoadedExternalToolConfig {
  const issues: ExternalToolIssue[] = [];
  const sources: string[] = [];
  const sourceStamps: Record<string, ExternalToolSourceStamp> = {};
  const reservedToolNames = options.reservedToolNames ?? new Set<string>();
  const userValue = options.userConfigPath
    ? readConfigValue(options.userConfigPath, issues, sources, sourceStamps)
    : null;
  const userServices = parseServices(userValue, options.userConfigPath ?? "", options.builtinToolNames, reservedToolNames, issues);

  // Merge layers outer -> inner with innermost-wins whole-slot replacement:
  // user config, then every ancestor .rind/external-tools.json from the
  // farthest parent down to workspaceRoot itself. cwd_prefixes, when present,
  // gate mounting against the session workspace at every layer (an ancestor
  // config without them mounts for that directory and all of its descendants).
  const byName = new Map<string, ParsedService>();
  const mountOrWarn = (service: ParsedService): void => {
    const mounted =
      service.mount.cwdPrefixes.length > 0
        ? options.workspaceRoot !== null && matchesWorkspace(service.mount, options.workspaceRoot)
        : true;
    if (mounted) byName.set(service.name, service);
    else {
      record(issues, {
        kind: "note",
        code: "service_not_mounted",
        source: service.source,
        service: service.name,
        expected: "workspace matches one of mount.cwd_prefixes",
        message: `[external-tools] service "${service.name}" not mounted: workspace does not match mount.cwd_prefixes`,
      });
    }
  };
  for (const service of userServices) {
    mountOrWarn(service);
  }

  if (options.workspaceRoot !== null) {
    for (const layerPath of discoverAncestorConfigPaths(options.workspaceRoot, options.userConfigPath, issues)) {
      const layerValue = readConfigValue(layerPath, issues, sources, sourceStamps);
      const layerServices = parseServices(
        layerValue,
        layerPath,
        options.builtinToolNames,
        reservedToolNames,
        issues,
      );
      for (const service of layerServices) {
        mountOrWarn(service);
      }
    }
  }

  // Final pass: global per-tool name dedup in mount order; a slot that loses all
  // of its tools is dropped. Project overrides have already replaced user slots,
  // so a replaced slot's names cannot leak into this pass.
  const slots: ExternalTool[] = [];
  const claimed = new Set<string>();
  for (const service of byName.values()) {
    if (slots.length >= MAX_SLOTS) {
      skipService(issues, {
        code: "slot_limit_exceeded",
        source: service.source,
        service: service.name,
        expected: `mounted slots <= ${MAX_SLOTS}`,
        reason: `more than ${MAX_SLOTS} mounted slots`,
      });
      continue;
    }
    const kept = service.tool.tools.filter(declaration => {
      if (claimed.has(declaration.name)) {
        record(issues, {
          code: "tool_name_duplicate_global",
          source: service.source,
          service: service.name,
          tool: safeIssueIdentifier(declaration.name),
          expected: "tool names are unique across mounted slots",
          message: `[external-tools] skipped tool "${declaration.name}" in service "${service.name}": duplicate tool name`,
        });
        return false;
      }
      claimed.add(declaration.name);
      return true;
    });
    if (kept.length === 0) {
      skipService(issues, {
        code: "service_no_unique_tools",
        source: service.source,
        service: service.name,
        expected: "a service keeps at least one uniquely named tool",
        reason: "no unique tool declarations left after dedup",
      });
      continue;
    }
    if (kept.length !== service.tool.tools.length) {
      slots.push(service.tool.withTools(kept));
      continue;
    }
    slots.push(service.tool);
  }
  const rejected = issues.filter(issue => issue.kind === "rejected");
  return {
    slots,
    warnings: issues.map(issue => issue.message),
    issues,
    rejected,
    notes: issues.filter(issue => issue.kind === "note"),
    sources,
    sourceStamps,
  };
}

/**
 * Names a config tool must never collide with: the builtin catalog plus the
 * main slot's declarations (e.g. the agent-management bridge's
 * `agent_management`). The one rule for sessions and `rind external-tools
 * check`, so the two cannot disagree about a config.
 */
export function reservedExternalToolNames(mainSlotTools?: readonly string[] | null): ReadonlySet<string> {
  const reserved = new Set<string>(BUILTIN_TOOL_NAMES);
  for (const name of mainSlotTools ?? []) reserved.add(name);
  return reserved;
}

/** Where a session reads its user-level config when no other path is given. */
export function defaultExternalToolConfigPath(rindHome: string = resolveRindHome()): string {
  return path.join(rindHome, EXTERNAL_TOOLS_CONFIG_FILENAME);
}

export interface ExternalToolConfigCheckInput {
  /**
   * Check the way a session in this directory loads its config: the user
   * config plus every `.rind/external-tools.json` from here up to the
   * filesystem root. Defaults to the current directory.
   */
  workspaceRoot?: string | null;
  /**
   * Check only these files. Each is loaded on its own and nothing else is
   * read: no user config, no ancestor directories. `mount.cwd_prefixes` has
   * no workspace to match, so a directory-gated service is a note.
   */
  files?: readonly string[];
  /** The user-level config a session would read; defaults to the session default. */
  userConfigPath?: string | null;
  /**
   * Tool names of the main slot a session here would have, e.g.
   * `["agent_management"]` for a session started with the management bridge.
   */
  mainSlotTools?: readonly string[] | null;
}

export interface ExternalToolConfigCheckResult {
  /** Nothing rejected and nothing failed to be checked. */
  ok: boolean;
  /**
   * True when an input file could not be checked at all (missing, not a
   * regular file, unreadable): the command's exit code 2. Never a verdict on
   * any config.
   */
  failed: boolean;
  issues: ExternalToolIssue[];
  rejected: ExternalToolIssue[];
  notes: ExternalToolIssue[];
  /** Services a session in `workspaceRoot` would mount, in mount order (directory mode). */
  mounted: string[];
  sources: string[];
  /** Input files that could not be checked, with an `ENOENT`-style reason. */
  failures: Array<{ path: string; error: string }>;
  workspaceRoot: string | null;
  userConfigPath: string | null;
  files: readonly string[] | null;
}

/**
 * Why a file named with `--file` could not be checked at all, or `null` when
 * its contents were read (whatever the verdict on them). Reading it is the
 * loader's job: this only reads the loader's own file-level outcome.
 */
function uncheckedFileError(issues: readonly ExternalToolIssue[], file: string): string | null {
  for (const issue of issues) {
    if (issue.source !== file) continue;
    if (issue.code === "file_unreadable") return issue.actual?.kind === "error" ? issue.actual.value : "unreadable";
    if (issue.code === "file_not_regular") return "not a regular file";
  }
  return null;
}

/** `ENOENT`-style reason a path the loader found nothing at cannot be stated. */
function statFileError(file: string): string {
  try {
    fs.statSync(file);
    return "not a regular file";
  } catch (exc) {
    const error = exc as NodeJS.ErrnoException;
    return safeIssueIdentifier(error.code) ?? safeIssueIdentifier(error.name) ?? "unreadable";
  }
}

/**
 * Validate external tool config without starting anything: reads the same
 * files, through the same loader and the same reserved-name rule as a
 * session, and writes nothing. Used by `rind external-tools check`.
 */
export function checkExternalToolConfig(input: ExternalToolConfigCheckInput = {}): ExternalToolConfigCheckResult {
  const rule = { builtinToolNames: BUILTIN_TOOL_NAMES, reservedToolNames: reservedExternalToolNames(input.mainSlotTools) };
  if (input.files && input.files.length > 0) {
    const issues: ExternalToolIssue[] = [];
    const mounted: string[] = [];
    const sources: string[] = [];
    const failures: Array<{ path: string; error: string }> = [];
    for (const file of input.files) {
      const loaded = loadExternalToolConfigSlots({ ...rule, userConfigPath: file, workspaceRoot: null });
      // A file that cannot be read is not a verdict on any config: it is an
      // input that could not be checked. For a session a missing path simply
      // means "no config here"; named on the command line, it is an error.
      const unchecked = uncheckedFileError(loaded.issues, file) ?? (loaded.sources.includes(file) ? null : statFileError(file));
      if (unchecked !== null) {
        failures.push({ path: file, error: unchecked });
        continue;
      }
      issues.push(...loaded.issues);
      sources.push(...loaded.sources);
      mounted.push(...loaded.slots.map(slot => slot.serviceName));
    }
    const rejected = issues.filter(issue => issue.kind === "rejected");
    return {
      ok: rejected.length === 0 && failures.length === 0,
      failed: failures.length > 0,
      issues,
      rejected,
      notes: issues.filter(issue => issue.kind === "note"),
      mounted,
      sources,
      failures,
      workspaceRoot: null,
      userConfigPath: null,
      files: input.files,
    };
  }
  const workspaceRoot = input.workspaceRoot ?? process.cwd();
  const userConfigPath = input.userConfigPath === undefined ? defaultExternalToolConfigPath() : input.userConfigPath;
  const loaded = loadExternalToolConfigSlots({ ...rule, userConfigPath, workspaceRoot });
  return {
    ok: loaded.rejected.length === 0,
    failed: false,
    issues: loaded.issues,
    rejected: loaded.rejected,
    notes: loaded.notes,
    mounted: loaded.slots.map(slot => slot.serviceName),
    sources: loaded.sources,
    failures: [],
    workspaceRoot,
    userConfigPath,
    files: null,
  };
}
