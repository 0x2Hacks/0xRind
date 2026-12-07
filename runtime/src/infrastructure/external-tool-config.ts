import fs from "node:fs";
import path from "node:path";
import { ExternalTool, HostToolDeclaration, parseLoopbackBaseUrl } from "./tools/control-tools.js";
import type { ToolParametersSchema } from "./tools/registry.js";

/**
 * Multi-slot ExternalTool configuration loader (phase 1, Rind core).
 *
 * Reads an ordered list of user-configured external tool services from
 * `~/.rind/external-tools.json` plus an optional per-workspace
 * `<workspace>/.rind/external-tools.json` (same-name services are replaced as
 * a whole slot). The main agent-management slot is untouched: this module only
 * produces the extra slots (`extra[]`), and every failure degrades to a
 * warning — a broken config file must never block session startup.
 */

export const EXTERNAL_TOOLS_CONFIG_FILENAME = "external-tools.json";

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
  warnings: string[];
}

interface ParsedService {
  name: string;
  tool: ExternalTool;
  mount: { mode: "always" | "project"; cwdPrefixes: readonly string[] };
}

function warn(warnings: string[], service: string, reason: string): void {
  warnings.push(`[external-tools] skipped service "${service}": ${reason}`);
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

function readFileIfPresent(file: string): { present: boolean; raw: string | null; error: string | null } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { present: false, raw: null, error: null };
  }
  if (!stat.isFile()) return { present: false, raw: null, error: "not a regular file" };
  // The config may carry secrets via env references; refuse world-writable files.
  if (stat.mode & 0o002) {
    return { present: false, raw: null, error: "config file must not be other-writable (chmod 600)" };
  }
  try {
    return { present: true, raw: fs.readFileSync(file, "utf8"), error: null };
  } catch (exc) {
    return { present: false, raw: null, error: (exc as Error).message || String(exc) };
  }
}

function parseServices(
  value: unknown,
  source: string,
  builtinToolNames: ReadonlySet<string>,
  reservedToolNames: ReadonlySet<string>,
  warnings: string[],
): ParsedService[] {
  if (value === null) return [];
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.services)) {
    warnings.push(`[external-tools] skipped config ${source}: expected {"version":1,"services":[...]}`);
    return [];
  }
  const seenInFile = new Set<string>();
  const parsed: ParsedService[] = [];
  for (const entry of value.services) {
    const service = parseService(entry, source, builtinToolNames, reservedToolNames, seenInFile, warnings);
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
  warnings: string[],
): ParsedService | null {
  if (!isRecord(entry)) {
    warnings.push(`[external-tools] skipped a service in ${source}: entry must be an object`);
    return null;
  }
  const name = asString(entry.name);
  const fail = (reason: string): null => {
    warn(warnings, name ?? "?", reason);
    return null;
  };
  if (!name || !SERVICE_NAME_RE.test(name)) return fail("name must match ^[a-z][a-z0-9_-]{0,15}$");
  // Reserve the name immediately: an earlier same-name service that later fails
  // validation still shadows this one (fail-closed on ambiguous config).
  if (seenInFile.has(name)) return fail(`duplicate service name "${name}"`);
  seenInFile.add(name);
  if (entry.skill_files !== undefined) return fail("skill_files is reserved for the main slot");
  if (entry.lifecycle !== undefined) return fail("lifecycle is reserved for the main slot");

  const transport = entry.transport === undefined ? "stdio" : asString(entry.transport);
  if (transport !== "stdio" && transport !== "http") return fail("transport must be \"stdio\" or \"http\"");

  const timeoutMsRaw = entry.timeout_ms === undefined ? DEFAULT_TOOL_TIMEOUT_MS : entry.timeout_ms;
  if (typeof timeoutMsRaw !== "number" || !Number.isFinite(timeoutMsRaw) || timeoutMsRaw < 1) {
    return fail("timeout_ms must be a positive number");
  }
  const timeoutMs = Math.min(Math.round(timeoutMsRaw), MAX_TOOL_TIMEOUT_MS);

  const maxBytesRaw = entry.max_response_bytes === undefined ? DEFAULT_MAX_RESPONSE_BYTES : entry.max_response_bytes;
  if (typeof maxBytesRaw !== "number" || !Number.isFinite(maxBytesRaw) || maxBytesRaw < 1024) {
    return fail("max_response_bytes must be a number >= 1024");
  }
  const maxResponseBytes = Math.min(Math.round(maxBytesRaw), MAX_RESPONSE_BYTES_CAP);

  const instructions = expandEnvRefs(asString(entry.instructions) ?? "");
  if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
    return fail(`instructions exceed ${MAX_INSTRUCTIONS_CHARS} chars`);
  }

  // Tools
  const rawTools = entry.tools;
  if (!Array.isArray(rawTools) || rawTools.length === 0) return fail("tools must be a non-empty array");
  if (rawTools.length > MAX_TOOLS_PER_SLOT) return fail(`more than ${MAX_TOOLS_PER_SLOT} tool declarations`);
  const declarations: HostToolDeclaration[] = [];
  const seenToolNames = new Set<string>();
  for (const rawTool of rawTools) {
    const tool = parseToolDeclaration(rawTool, name, builtinToolNames, reservedToolNames, seenToolNames, warnings);
    if (tool) declarations.push(tool);
  }
  if (declarations.length === 0) return fail("no valid tool declarations");

  let tool: ExternalTool;
  if (transport === "http") {
    const baseUrlRaw = expandEnvRefs(asString(entry.base_url) ?? "");
    const baseUrl = parseLoopbackBaseUrl(baseUrlRaw);
    if (!baseUrl) {
      return fail("base_url must be a loopback http(s) URL (127.0.0.1/localhost/[::1])");
    }
    const authEnv = entry.auth_env === undefined ? null : asString(entry.auth_env);
    if (authEnv !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(authEnv)) return fail("auth_env must be an env var name");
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
    if (!path.isAbsolute(command)) return fail("command must be an absolute path");
    const rawArgs = entry.args === undefined ? [] : entry.args;
    if (!Array.isArray(rawArgs) || !rawArgs.every(a => typeof a === "string")) {
      return fail("args must be an array of strings");
    }
    const rawEnv = entry.env === undefined ? {} : entry.env;
    if (!isRecord(rawEnv) || !Object.entries(rawEnv).every(([k, v]) => typeof k === "string" && typeof v === "string")) {
      return fail("env must map string names to string values");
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
  if (!isRecord(mountRaw)) return fail("mount must be an object");
  const mode = mountRaw.mode === undefined ? "always" : asString(mountRaw.mode);
  const cwdPrefixesRaw = mountRaw.cwd_prefixes === undefined ? [] : mountRaw.cwd_prefixes;
  if (!Array.isArray(cwdPrefixesRaw) || !cwdPrefixesRaw.every(p => typeof p === "string")) {
    return fail("mount.cwd_prefixes must be an array of strings");
  }
  if (mode !== "always" && mode !== "project" && mode !== "*") {
    return fail("mount.mode must be \"always\", \"project\", or \"*\"");
  }
  return {
    name,
    tool,
    mount: { mode: mode === "*" ? "always" : (mode as "always" | "project"), cwdPrefixes: cwdPrefixesRaw as string[] },
  };
}

function parseToolDeclaration(
  rawTool: unknown,
  serviceName: string,
  builtinToolNames: ReadonlySet<string>,
  reservedToolNames: ReadonlySet<string>,
  seenToolNames: Set<string>,
  warnings: string[],
): HostToolDeclaration | null {
  const drop = (reason: string): null => {
    warnings.push(`[external-tools] skipped tool in service "${serviceName}": ${reason}`);
    return null;
  };
  if (!isRecord(rawTool) || typeof rawTool.name !== "string" || typeof rawTool.description !== "string") {
    return drop("each tool needs a name and a description");
  }
  if (builtinToolNames.has(rawTool.name)) {
    return drop(`tool name "${rawTool.name}" collides with a builtin tool`);
  }
  if (reservedToolNames.has(rawTool.name)) {
    return drop(`tool name "${rawTool.name}" collides with a reserved main-slot tool`);
  }
  if (!new RegExp(`^${serviceName}_[a-z][a-z0-9_]*$`).test(rawTool.name)) {
    return drop(`tool name "${rawTool.name}" must be prefixed "${serviceName}_"`);
  }
  if (seenToolNames.has(rawTool.name)) {
    return drop(`duplicate tool name "${rawTool.name}"`);
  }
  if (rawTool.description.length > MAX_DESCRIPTION_CHARS) {
    return drop(`description for "${rawTool.name}" exceeds ${MAX_DESCRIPTION_CHARS} chars`);
  }
  const parameters = rawTool.parameters;
  if (
    !isRecord(parameters) ||
    parameters.type !== "object" ||
    !isRecord(parameters.properties)
  ) {
    return drop(`tool "${rawTool.name}" needs an object parameter schema with properties`);
  }
  seenToolNames.add(rawTool.name);
  return {
    name: rawTool.name,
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
  const warnings: string[] = [];
  const userConfig = options.userConfigPath
    ? readFileIfPresent(options.userConfigPath)
    : { present: false as const, raw: null, error: null };
  let userValue: unknown = null;
  if (userConfig.error) {
    warnings.push(`[external-tools] skipped config ${options.userConfigPath}: ${userConfig.error}`);
  } else if (userConfig.present) {
    try {
      userValue = JSON.parse(userConfig.raw!);
    } catch (exc) {
      warnings.push(`[external-tools] skipped config ${options.userConfigPath}: ${(exc as Error).message}`);
    }
  }
  const userServices = parseServices(
    userValue,
    options.userConfigPath ?? "",
    options.builtinToolNames,
    options.reservedToolNames ?? new Set<string>(),
    warnings,
  );

  // Project-level config: same-name services replace the user-level slot wholesale.
  const byName = new Map<string, ParsedService>();
  for (const service of userServices) {
    // cwd_prefixes, when present, gate mounting regardless of mode; without
    // them "always"/"*" slots mount for every workspace.
    const mounted =
      service.mount.cwdPrefixes.length > 0
        ? options.workspaceRoot !== null && matchesWorkspace(service.mount, options.workspaceRoot)
        : true;
    if (mounted) byName.set(service.name, service);
    else warnings.push(`[external-tools] service "${service.name}" not mounted: workspace does not match mount.cwd_prefixes`);
  }

  if (options.workspaceRoot !== null) {
    const projectPath = path.join(options.workspaceRoot, ".rind", EXTERNAL_TOOLS_CONFIG_FILENAME);
    const projectConfig = readFileIfPresent(projectPath);
    let projectValue: unknown = null;
    if (projectConfig.error) {
      warnings.push(`[external-tools] skipped config ${projectPath}: ${projectConfig.error}`);
    } else if (projectConfig.present) {
      try {
        projectValue = JSON.parse(projectConfig.raw!);
      } catch (exc) {
        warnings.push(`[external-tools] skipped config ${projectPath}: ${(exc as Error).message}`);
      }
      const projectServices = parseServices(
        projectValue,
        projectPath,
        options.builtinToolNames,
        options.reservedToolNames ?? new Set<string>(),
        warnings,
      );
      for (const service of projectServices) {
        byName.set(service.name, service);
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
      warn(warnings, service.name, `more than ${MAX_SLOTS} mounted slots`);
      continue;
    }
    const kept = service.tool.tools.filter(declaration => {
      if (claimed.has(declaration.name)) {
        warnings.push(`[external-tools] skipped tool "${declaration.name}" in service "${service.name}": duplicate tool name`);
        return false;
      }
      claimed.add(declaration.name);
      return true;
    });
    if (kept.length === 0) {
      warn(warnings, service.name, "no unique tool declarations left after dedup");
      continue;
    }
    if (kept.length !== service.tool.tools.length) {
      slots.push(service.tool.withTools(kept));
      continue;
    }
    slots.push(service.tool);
  }
  return { slots, warnings };
}
