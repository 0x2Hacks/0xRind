import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { CancellationToken } from "../../domain/cancellation.js";
import { CancelledError } from "../../domain/errors.js";
import {
  GOAL_TERMINAL_STATUSES,
  type ImageAttachment,
  type PlanItem,
  normalizeGoalStatus,
  normalizePlan,
  toolCancelled,
  toolError,
  toolOk,
} from "../../domain/models.js";
import { writePlan } from "../persistence/session-store.js";
import { buildFileToolSpecs, type FileMutationQueue } from "./file-tools.js";
import { ToolSpec, type ToolParametersSchema } from "./registry.js";
import { buildShellToolSpecs, type ShellTools } from "./shell-tools.js";
import { buildWebToolSpecs, type WebSessions } from "./web-tools.js";

/** Main-slot call timeout, preserved verbatim from the pre-multi-slot behavior. */
export const DEFAULT_CALL_TIMEOUT_MS = 125_000;

/** Parse a base URL and only accept loopback targets (SSRF hardening). */
export function parseLoopbackBaseUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback =
    hostname === "localhost" ||
    hostname === "::1" ||
    (/^127\./.test(hostname) &&
      hostname.split(".").every(part => /^\d+$/.test(part) && Number(part) <= 255));
  return loopback ? url : null;
}

/** UTF-8 byte-safe truncation: the result never exceeds maxBytes when encoded. */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  // Back up over continuation bytes so the cut lands on a codepoint boundary
  // (a naive subarray cut would emit U+FFFD, which can overshoot the cap).
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

const INVALID_ARGS_MESSAGE_MAX_CHARS = 600;
const UPSTREAM_ERROR_EXTRA_MAX_BYTES = 512;
/** Budget for the extra-fields JSON itself; the rest goes to the truncation marker. */
const UPSTREAM_ERROR_EXTRA_BUDGET_BYTES = 460;
const UPSTREAM_ERROR_RESERVED_FIELDS = new Set(["code", "message"]);

function schemaTypeMatches(defType: unknown, value: unknown): boolean {
  const types = Array.isArray(defType) ? defType : [defType];
  return types.some(t => {
    switch (t) {
      case "string":
        return typeof value === "string";
      case "number":
        return typeof value === "number";
      case "integer":
        return typeof value === "number" && Number.isInteger(value);
      case "boolean":
        return typeof value === "boolean";
      case "array":
        return Array.isArray(value);
      case "object":
        return value !== null && typeof value === "object" && !Array.isArray(value);
      case "null":
        return value === null;
      default:
        return true; // complex/unknown declarations: leave the verdict to the host
    }
  });
}

/**
 * Lightweight local JSON-Schema pre-check, run before any upstream HTTP/stdio
 * traffic. Validates the visible arguments against the tool's declared
 * parameters: required keys, additionalProperties:false unknown keys, enum
 * membership, numeric minimum/maximum, and basic declared types. Returns a
 * human-readable correction message, or null when the args satisfy the
 * declaration (or declare nothing checkable).
 */
function validateHostToolArgs(
  declaration: HostToolDeclaration,
  visible: Record<string, unknown>,
): string | null {
  const schema = declaration.parameters;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const problems: string[] = [];
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    if (!(key in visible) || visible[key] === undefined) {
      problems.push(`missing required parameter "${key}"`);
    }
  }
  if (schema.additionalProperties === false) {
    const unknownKeys = Object.keys(visible).filter(key => !(key in properties));
    if (unknownKeys.length > 0) {
      problems.push(
        `unknown parameter(s) ${unknownKeys.map(k => `"${k}"`).join(", ")}; allowed: [${Object.keys(properties).map(k => `"${k}"`).join(", ")}]`,
      );
    }
  }
  for (const [key, def] of Object.entries(properties)) {
    const value = visible[key];
    if (value === undefined) continue;
    const defRecord = (def ?? {}) as Record<string, unknown>;
    if (defRecord.type !== undefined && !schemaTypeMatches(defRecord.type, value)) {
      problems.push(`parameter "${key}" must be of type ${JSON.stringify(defRecord.type)}`);
      continue; // a type-mismatched value cannot pass semantic checks either
    }
    if (Array.isArray(defRecord.enum) && !defRecord.enum.some(option => option === value)) {
      problems.push(
        `parameter "${key}" must be one of ${JSON.stringify(defRecord.enum).slice(0, 200)}`,
      );
    }
    if (typeof value === "number") {
      if (typeof defRecord.minimum === "number" && value < defRecord.minimum) {
        problems.push(`parameter "${key}" must be >= ${defRecord.minimum}`);
      }
      if (typeof defRecord.maximum === "number" && value > defRecord.maximum) {
        problems.push(`parameter "${key}" must be <= ${defRecord.maximum}`);
      }
    }
  }
  if (problems.length === 0) return null;
  const message = `Invalid arguments: ${problems.join("; ")}. No upstream call was made; fix the arguments and retry.`;
  return message.length > INVALID_ARGS_MESSAGE_MAX_CHARS
    ? truncateUtf8Bytes(message, INVALID_ARGS_MESSAGE_MAX_CHARS)
    : message;
}

/**
 * Serialize upstream error-envelope extras (allowed_params, legal_methods,
 * hint, ...) into a compact bounded JSON fragment so corrective hints reach
 * the model. Reserved fields (code/message) are already surfaced separately;
 * everything else is appended to the error message under a byte cap so a
 * malformed oversized error cannot bloat the context.
 */
function upstreamErrorExtras(failure: Record<string, unknown>): string {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(failure)) {
    if (!UPSTREAM_ERROR_RESERVED_FIELDS.has(key)) extra[key] = value;
  }
  if (Object.keys(extra).length === 0) return "";
  let text = JSON.stringify(extra);
  if (Buffer.byteLength(text, "utf8") > UPSTREAM_ERROR_EXTRA_MAX_BYTES) {
    text = `${truncateUtf8Bytes(text, UPSTREAM_ERROR_EXTRA_BUDGET_BYTES)}…[extra fields truncated]`;
  }
  return text;
}

const PLAN_CLOSE_OUT_REMINDER =
  "Finish executable steps or cancel/clear deferred, cross-date, or user-waiting items before final delivery.";

/**
 * Close-out feedback returned by `update_plan`. The tool result is the first
 * place the model looks after writing a plan, so the unfinished-step count is
 * reported here (before the final response is drafted) instead of only being
 * caught later by Plan-Guard.
 */
function planCloseOutMessage(plan: readonly PlanItem[]): string {
  if (plan.length === 0) return "Plan cleared — ready to deliver.";
  let completed = 0;
  let cancelled = 0;
  let inProgress = 0;
  let pending = 0;
  for (const item of plan) {
    switch (item.status) {
      case "completed":
        completed += 1;
        break;
      case "cancelled":
        cancelled += 1;
        break;
      case "in_progress":
        inProgress += 1;
        break;
      case "pending":
        pending += 1;
        break;
    }
  }
  const progress = `${completed}/${plan.length} completed${cancelled > 0 ? `, ${cancelled} cancelled` : ""}`;
  // Spec wording: "Plan updated (3/3 completed — ready to deliver)."
  if (inProgress + pending === 0) {
    return `Plan updated (${progress} — ready to deliver).`;
  }
  const remaining: string[] = [];
  if (inProgress > 0) remaining.push(`${inProgress} in_progress`);
  if (pending > 0) remaining.push(`${pending} pending`);
  return `Plan updated (${progress}; remaining: ${remaining.join(", ")}). ${PLAN_CLOSE_OUT_REMINDER}`;
}

export function updatePlan(plan: unknown, sessionBase: string | null): string {
  let closeOut = "";
  try {
    const normalized = normalizePlan(plan);
    writePlan(normalized, sessionBase);
    closeOut = planCloseOutMessage(normalized);
  } catch (exc) {
    const err = exc as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") {
      return toolError("update_plan", err.message, "NotFound");
    }
    if (err instanceof Error) {
      if (err.message.includes("session_base")) {
        return toolError("update_plan", err.message, "NotFound");
      }
      return toolError("update_plan", err.message, "ValidationError");
    }
    return toolError("update_plan", String(exc), "Error");
  }
  return toolOk("update_plan", closeOut);
}

export function createPlanToolSpec(sessionBaseProvider?: (() => string | null) | null): ToolSpec {
  return new ToolSpec({
    name: "update_plan",
    isAsync: false,
    description:
      "Maintain a lightweight plan for a multi-step task. Use it strictly for steps that can be executed directly in the current turn or its execution chain: never put cross-date schedules, future watchdogs or reminders, or items that wait on the user or on an external reply into plan (report those in prose or keep them in an on-disk ledger instead). Every call must submit the complete list; array order is both the display and the execution priority. Stores control state only, not factual summaries. Status must be pending, in_progress, completed, or cancelled, with at most one in_progress; mark a step completed only after the work is done and verified. Before the final delivery, mark every step completed (done and verified) or cancelled (dropped or deferred), or clear the plan with an empty array; the result reports how many steps remain unfinished.",
    parameters: {
      type: "object",
      properties: {
        plan: {
          description:
            "The complete plan of current-turn executable steps; pass an empty array to clear the current plan.",
          type: "array",
          items: {
            type: "object",
            properties: {
              step: { type: "string", minLength: 1 },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "cancelled"],
              },
            },
            required: ["step", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["plan"],
    },
    handler: args => updatePlan(args.plan, sessionBaseProvider ? sessionBaseProvider() : null),
  });
}

export function createGoalToolSpec(
  setGoalStatus: (status: string) => Promise<Record<string, unknown>>,
): ToolSpec {
  return new ToolSpec({
    name: "update_goal",
    description:
      "Finish the active persistent goal only after verifying the requested end state, or mark it blocked when meaningful progress is impossible.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "The goal terminal status.",
          enum: ["complete", "blocked"],
        },
      },
      required: ["status"],
    },
    handler: async args => {
      try {
        const normalized = normalizeGoalStatus(args.status);
        if (!GOAL_TERMINAL_STATUSES.has(normalized)) {
          throw new Error("update_goal can only set complete or blocked.");
        }
        const goal = await setGoalStatus(normalized);
        return toolOk("update_goal", goal);
      } catch (exc) {
        const err = exc as Error;
        return toolError("update_goal", err.message || String(exc), "ValidationError");
      }
    },
  });
}

export function askUserQuestion(
  _questions: ReadonlyArray<Record<string, unknown>>,
): string {
  return toolError(
    "ask_user_question",
    "No user-question responder is available in this execution environment.",
    "UserQuestionUnsupported",
  );
}

export const USER_QUESTION_TOOL_SPECS: readonly ToolSpec[] = [
  new ToolSpec({
    name: "ask_user_question",
    isAsync: false,
    description:
      "Ask the user a decision they must own (direction, budget, risk, an irreversible change, a preference) that cannot be resolved by inspecting the workspace. Explore relevant context first; do not ask about discoverable facts, routine permissions, or technical micro-choices. End the message before the call with a compact decision brief: the goal, the evidence on both sides, each option's cost and consequence, and plain definitions for new terms.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          description:
            "Usually one question. Present several together only when they decide the same thing.",
          items: {
            type: "object",
            properties: {
              header: {
                type: "string",
                description: "Short step label (1-3 words, <=20 chars, e.g. 'Scope').",
              },
              question: {
                type: "string",
                description:
                  "One short question in plain language, shown to the user. Keep evidence, definitions, and trade-offs in the brief or the option descriptions, not here.",
              },
              options: {
                type: ["array", "null"],
                default: null,
                description:
                  'Optional preset choices (2-5 items). If you recommend a specific option, put it first and suffix its label with " (Recommended)". Never include an "Other" catch-all item; the UI adds free-text input automatically.',
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "Concise choice label (1-5 words)." },
                    description: { type: "string", description: "One-line explanation or tradeoff." },
                  },
                  required: ["label", "description"],
                  additionalProperties: false,
                },
              },
              multiple: {
                type: "boolean",
                description: "Set true to allow selecting multiple choices.",
              },
            },
            required: ["question"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
    handler: args =>
      askUserQuestion(
        Array.isArray(args.questions) ? (args.questions as ReadonlyArray<Record<string, unknown>>) : [],
      ),
  }),
];

export interface HostToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParametersSchema;
}

/**
 * Every builtin tool name the catalog can emit. Config-loaded external slots
 * must never collide with these (also protects refreshSystemPrompt, which
 * switches prompt sections based on the presence of specific tool names).
 */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "ask_user_question",
  "bash",
  "bash_output",
  "edit_file",
  "fetch_web_page",
  "glob",
  "grep",
  "read_file",
  "search_web",
  "task_control",
  "update_goal",
  "update_plan",
  "write_file",
]);

function parseDeclarations(raw: unknown): HostToolDeclaration[] {
  if (!Array.isArray(raw)) {
    throw new Error("External tools must be a list of declarations.");
  }
  const declarations: HostToolDeclaration[] = [];
  for (const item of raw) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as Record<string, unknown>).name !== "string" ||
      typeof (item as Record<string, unknown>).description !== "string"
    ) {
      throw new Error("Each external tool needs a name and a description.");
    }
    const obj = item as Record<string, unknown>;
    const parameters = obj.parameters as Record<string, unknown> | undefined;
    if (
      !parameters ||
      typeof parameters !== "object" ||
      parameters.type !== "object" ||
      !parameters.properties ||
      typeof parameters.properties !== "object"
    ) {
      throw new Error(`External tool ${obj.name as string} needs an object parameter schema.`);
    }
    declarations.push({
      name: obj.name as string,
      description: obj.description as string,
      parameters: {
        ...(parameters as unknown as ToolParametersSchema),
        required: Array.isArray(parameters.required) ? (parameters.required as string[]) : [],
      },
    });
  }
  return declarations;
}

export class ExternalTool {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly tools: readonly HostToolDeclaration[];
  readonly instructions: string;
  readonly lifecycle: Record<string, unknown> | null;
  readonly skill_files: readonly string[];
  /** "stdio" (default) spawns command per call; "http" posts to a loopback URL. */
  readonly transport: "stdio" | "http";
  /** Config slot identity ("" for the main slot); used for instruction scoping. */
  readonly serviceName: string;
  readonly baseUrl: string;
  readonly authEnv: string | null;
  /** Per-call timeout; main-slot instances keep the hardcoded 125s default. */
  readonly timeoutMs: number;
  /** Raw reply size cap; null/0 disables (main slot is uncapped, unchanged). */
  readonly maxResponseBytes: number;

  constructor(options: {
    command: string;
    args: readonly string[];
    env: Record<string, string>;
    tools: readonly HostToolDeclaration[];
    instructions?: string;
    lifecycle?: Record<string, unknown> | null;
    skillFiles?: readonly string[];
    transport?: "stdio" | "http";
    serviceName?: string;
    baseUrl?: string;
    authEnv?: string | null;
    timeoutMs?: number | null;
    maxResponseBytes?: number | null;
  }) {
    this.command = options.command;
    this.args = [...options.args];
    this.env = { ...options.env };
    this.tools = [...options.tools];
    this.instructions = options.instructions ?? "";
    this.lifecycle = options.lifecycle ?? null;
    this.skill_files = [...(options.skillFiles ?? [])];
    this.transport = options.transport ?? "stdio";
    this.serviceName = options.serviceName ?? "";
    this.baseUrl = options.baseUrl ?? "";
    this.authEnv = options.authEnv ?? null;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_CALL_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? 0;
  }

  /** Copy of this slot with a different tool declaration list (config dedup). */
  withTools(tools: readonly HostToolDeclaration[]): ExternalTool {
    return new ExternalTool({
      command: this.command,
      args: this.args,
      env: this.env,
      tools,
      instructions: this.instructions,
      lifecycle: this.lifecycle,
      skillFiles: this.skill_files,
      transport: this.transport,
      serviceName: this.serviceName,
      baseUrl: this.baseUrl,
      authEnv: this.authEnv,
      timeoutMs: this.timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
    });
  }

  static fromJson(raw: string | null | undefined): ExternalTool | null {
    if (!raw) return null;
    const value = JSON.parse(raw) as Record<string, unknown>;
    const command = value.command;
    if (typeof command !== "string" || !path.isAbsolute(command)) {
      throw new Error("External tool executable must be an absolute path.");
    }
    const args = value.args ?? [];
    const env = value.env ?? {};
    const skillFiles = value.skill_files ?? [];
    if (!Array.isArray(args) || !args.every(a => typeof a === "string")) {
      throw new Error("External tool arguments must be strings.");
    }
    if (
      !env ||
      typeof env !== "object" ||
      Array.isArray(env) ||
      !Object.entries(env).every(([k, v]) => typeof k === "string" && typeof v === "string")
    ) {
      throw new Error("External tool environment must contain strings.");
    }
    if (
      !Array.isArray(skillFiles) ||
      !skillFiles.every(v => typeof v === "string" && path.isAbsolute(v))
    ) {
      throw new Error("External skill references must be absolute file paths.");
    }
    return new ExternalTool({
      command,
      args: args as string[],
      env: env as Record<string, string>,
      tools: parseDeclarations(value.tools ?? []),
      instructions: String(value.instructions ?? ""),
      lifecycle:
        value.lifecycle && typeof value.lifecycle === "object"
          ? (value.lifecycle as Record<string, unknown>)
          : null,
      skillFiles: skillFiles as string[],
    });
  }

  async call(
    sessionId: string,
    method: string,
    parameters: Record<string, unknown>,
    env?: Record<string, string> | null,
    cancellationToken?: CancellationToken | null,
  ): Promise<Record<string, unknown>> {
    if (cancellationToken?.isCancelled) {
      throw new CancelledError(cancellationToken.reason || "User interrupted");
    }
    if (this.transport === "http") {
      return await this.httpCall(sessionId, method, parameters, cancellationToken);
    }
    return await this.stdioCall(sessionId, method, parameters, env, cancellationToken);
  }

  /** Clamp an oversized raw reply down to a bounded, honest truncated shape. */
  private clampReply(rawText: string): Record<string, unknown> {
    if (!this.maxResponseBytes || Buffer.byteLength(rawText, "utf8") <= this.maxResponseBytes) {
      return JSON.parse(rawText) as Record<string, unknown>;
    }
    // Oversized reply: an ok:false error contract must stay an error (bounded),
    // never be disguised as a truncated ok:true result.
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {}
    if (parsed && parsed.ok === false) {
      const errObj =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : {};
      const budget = Math.max(256, Math.floor(this.maxResponseBytes / 4));
      const rawMessage = String(errObj.message ?? "External tool reported a failure.");
      const bounded = truncateUtf8Bytes(rawMessage, budget);
      return {
        ok: false,
        error: {
          code: String(errObj.code ?? "ETOOL_ERROR"),
          message:
            bounded === rawMessage ? bounded : `${bounded}…[message truncated to stay under the cap]`,
        },
      };
    }
    return this.truncatedReply(rawText);
  }

  /** Bounded honest shape for an oversized raw reply (byte-safe UTF-8 preview). */
  private truncatedReply(rawPrefix: string): Record<string, unknown> {
    const budget = Math.max(1024, Math.floor(this.maxResponseBytes / 2));
    const preview = truncateUtf8Bytes(rawPrefix, budget);
    return {
      ok: true,
      result: {
        truncated: true,
        note: `Reply exceeded the ${this.maxResponseBytes}-byte cap for this tool slot; showing the first ${Buffer.byteLength(preview, "utf8")} bytes.`,
        preview,
      },
    };
  }

  private httpCall(
    sessionId: string,
    method: string,
    parameters: Record<string, unknown>,
    cancellationToken?: CancellationToken | null,
  ): Promise<Record<string, unknown>> {
    // Defense in depth: the config loader already restricts slots to loopback,
    // but a direct call() must never reach a non-loopback target (SSRF guard).
    const url = parseLoopbackBaseUrl(this.baseUrl);
    if (!url) {
      throw new Error(`External tool base URL must be loopback (127.0.0.1/localhost/[::1]): ${this.baseUrl}`);
    }
    // node:http(s) direct connection, deliberately NOT global fetch:
    // configureHttpDispatcher installs an EnvHttpProxyAgent over globalThis.fetch
    // that would tunnel these loopback calls through any configured proxy
    // (leaking the bearer token and payload, and turning proxy CONNECT failures
    // into hangs). A raw socket request completely ignores proxy env vars.
    const target = new URL(`${url.href.replace(/\/+$/, "")}/tool/${encodeURIComponent(method)}`);
    const transport = url.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.authEnv && process.env[this.authEnv]) {
      headers.authorization = `Bearer ${process.env[this.authEnv]}`;
    }
    const payload = JSON.stringify({ params: parameters, runtime_session_id: sessionId });
    const status = (response: http.IncomingMessage): number => response.statusCode ?? 0;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let deregister = (): void => {};

      const finish = (next: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        deregister();
        next();
      };

      const request = transport.request(target, { method: "POST", headers }, (response) => {
        const code = status(response);
        // Parity with fetch's redirect:"error": never follow redirects.
        if (code >= 300 && code < 400) {
          response.resume();
          finish(() => reject(new Error(`External tool redirects are not allowed (HTTP ${code}).`)));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let exceeded = false;
        const finishBody = (): void => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString("utf8");
          if (code < 200 || code >= 300) {
            // Status verdict comes FIRST: an oversized HTTP 500 must surface as
            // an error, never be wrapped into an ok:true truncated result.
            if (!exceeded) {
              let reply: Record<string, unknown> | null = null;
              try {
                reply = JSON.parse(text) as Record<string, unknown>;
              } catch {}
              if (reply && reply.ok === false) {
                finish(() => resolve(this.clampReply(text)));
                return;
              }
            }
            finish(() => reject(new Error(`External tool HTTP ${code}.`)));
            return;
          }
          if (exceeded) {
            finish(() => resolve(this.truncatedReply(text)));
            return;
          }
          finish(() => {
            try {
              resolve(this.clampReply(text));
            } catch (err) {
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        };
        response.on("data", (chunk: Buffer) => {
          if (exceeded || settled) return;
          total += chunk.length;
          if (this.maxResponseBytes > 0 && total > this.maxResponseBytes) {
            exceeded = true;
            const keep = this.maxResponseBytes - (total - chunk.length);
            if (keep > 0) chunks.push(chunk.subarray(0, keep));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("aborted", () => finishBody());
        response.on("end", () => finishBody());
        response.on("error", () => {
          if (exceeded) finishBody();
          else finish(() => reject(new Error("External tool connection failed mid-reply.")));
        });
        response.on("close", () => {
          if (exceeded || !response.readableEnded) finishBody();
        });
      });

      timer = setTimeout(() => {
        finish(() => reject(new Error("External tool timed out.")));
        request.destroy();
      }, this.timeoutMs);

      deregister = cancellationToken
        ? cancellationToken.registerCallback(() => {
            finish(() => reject(new CancelledError(cancellationToken.reason || "User interrupted")));
            request.destroy();
          })
        : (): void => {};

      request.on("error", err => {
        if (settled) return;
        if (cancellationToken?.isCancelled) {
          finish(() => reject(new CancelledError(cancellationToken.reason || "User interrupted")));
          return;
        }
        finish(() => reject(err));
      });

      request.end(payload, "utf8");
    });
  }

  private async stdioCall(
    sessionId: string,
    method: string,
    parameters: Record<string, unknown>,
    env?: Record<string, string> | null,
    cancellationToken?: CancellationToken | null,
  ): Promise<Record<string, unknown>> {
    const mergedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") mergedEnv[k] = v;
    }
    Object.assign(mergedEnv, env ?? this.env);

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const proc = spawn(this.command, [...this.args], {
        stdio: ["pipe", "pipe", "pipe"],
        env: mergedEnv,
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const killProc = (): void => {
        if (proc.pid) {
          if (process.platform !== "win32") {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {}
          }
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProc();
        reject(new Error("External tool timed out."));
      }, this.timeoutMs);

      let deregister = (): void => {};
      if (cancellationToken) {
        deregister = cancellationToken.registerCallback(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          killProc();
          reject(new CancelledError(cancellationToken.reason || "User interrupted"));
        });
      }

      proc.stdout?.on("data", chunk => stdoutChunks.push(Buffer.from(chunk)));
      proc.stderr?.on("data", chunk => stderrChunks.push(Buffer.from(chunk)));

      // A bridge can close its end of stdin before the request is written: it
      // exits early, crashes on start, or is cancelled. A request larger than
      // the pipe buffer (64 KiB on Linux) is then still queued, the write fails
      // with EPIPE, and that error is emitted on proc.stdin, a stream that has
      // no error handler of its own. Unhandled it is an uncaught exception, and
      // it takes the shared Worker down with every session in it. So record it
      // and never throw; the close handler decides by exit code, because the
      // tool has already said what happened: non-zero means its stderr is the
      // reason, zero means it answered.
      let stdinErr: Error | null = null;
      proc.stdin?.on("error", err => {
        stdinErr = err;
      });

      proc.on("error", err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        deregister();
        reject(err);
      });

      proc.on("close", code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        deregister();
        if (code !== 0) {
          const stderrText = Buffer.concat(stderrChunks).toString("utf8").slice(-2000);
          // stderr first. A tool that exits without a word gets the reason its
          // request could not be written, when there is one.
          reject(new Error(stderrText || stdinErr?.message || "External tool failed."));
          return;
        }
        const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
        try {
          resolve(this.clampReply(stdoutText));
        } catch (err) {
          reject(err);
        }
      });

      const payload = JSON.stringify({
        method,
        params: parameters,
        runtimeSessionId: sessionId,
      });
      try {
        proc.stdin?.end(payload, "utf8");
      } catch (err) {
        stdinErr = err instanceof Error ? err : new Error(String(err));
      }
    });
  }

  async notify(
    phase: string,
    sessionId: string,
    parameters: Record<string, unknown>,
    cancellationToken?: CancellationToken | null,
  ): Promise<void> {
    if (!this.lifecycle) return;
    if (cancellationToken?.isCancelled) {
      throw new CancelledError(cancellationToken.reason || "User interrupted");
    }
    const method = String(this.lifecycle[phase] ?? "");
    const env =
      this.lifecycle.env && typeof this.lifecycle.env === "object"
        ? (this.lifecycle.env as Record<string, string>)
        : null;
    const result = await this.call(sessionId, method, parameters, env, cancellationToken);
    if (!result.ok) {
      const errObj =
        result.error && typeof result.error === "object"
          ? (result.error as Record<string, unknown>)
          : {};
      throw new Error(String(errObj.message || "Execution host rejected this turn."));
    }
  }

  specs(sessionId: string): ToolSpec[] {
    return this.tools.map(declaration => this.buildSpec(sessionId, declaration));
  }

  private buildSpec(sessionId: string, declaration: HostToolDeclaration): ToolSpec {
    return new ToolSpec({
      name: declaration.name,
      description: declaration.description,
      parameters: declaration.parameters,
      parallel: true,
      handler: async args => {
        const token = args._cancellation_token as CancellationToken | null | undefined;
        if (token?.isCancelled) {
          return toolCancelled(declaration.name, token.reason || "User interrupted");
        }
        const visible: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(args)) {
          if (!k.startsWith("_")) visible[k] = v;
        }
        // Local schema pre-check: reject fixable argument mistakes before any
        // upstream HTTP/stdio traffic so the model can retry immediately.
        const localProblem = validateHostToolArgs(declaration, visible);
        if (localProblem) {
          return toolError(declaration.name, localProblem, "INVALID_ARGS");
        }
        try {
          const reply = await this.call(sessionId, declaration.name, visible, null, token);
          if (reply.ok) {
            return toolOk(declaration.name, reply.result);
          }
          const failure =
            reply.error && typeof reply.error === "object"
              ? (reply.error as Record<string, unknown>)
              : {};
          const fallback = "The execution host refused this call.";
          const extras = upstreamErrorExtras(failure);
          const message = `${String(failure.message || fallback)}${extras ? ` | ${extras}` : ""}`;
          return toolError(
            declaration.name,
            message,
            String(failure.code || ""),
          );
        } catch (exc) {
          if (exc instanceof CancelledError || token?.isCancelled) {
            return toolCancelled(declaration.name, token?.reason || "User interrupted");
          }
          throw exc;
        }
      },
    });
  }
}

export function buildBuiltinToolSpecs(options: {
  shellTools: ShellTools;
  webSessions: WebSessions;
  mutationQueue?: FileMutationQueue | null;
  enableGoal?: boolean;
  enableUserQuestion?: boolean;
  setGoalStatus?: ((status: string) => Promise<Record<string, unknown>>) | null;
  workspaceRoot?: string | null;
  allowedRoots?: readonly string[] | null;
  sharedRoot?: string | null;
  sessionOutputRoot?: string | null;
  sessionBaseProvider?: (() => string | null) | null;
  captureImage?: ((path: string, token?: CancellationToken | null) => [ImageAttachment, string | null]) | null;
  imageInput?: () => boolean | null;
}): ToolSpec[] {
  const specs: ToolSpec[] = [
    ...buildFileToolSpecs({
      workspaceRoot: options.workspaceRoot,
      allowedRoots: options.allowedRoots,
      sharedRoot: options.sharedRoot,
      sessionOutputRoot: options.sessionOutputRoot,
      mutationQueue: options.mutationQueue,
      captureImage: options.captureImage,
      imageInput: options.imageInput,
      sessionBaseProvider: options.sessionBaseProvider,
    }),
  ];
  if (options.enableUserQuestion ?? true) {
    specs.unshift(...USER_QUESTION_TOOL_SPECS);
  }
  specs.push(...buildShellToolSpecs(options.shellTools, options.workspaceRoot));
  specs.push(createPlanToolSpec(options.sessionBaseProvider));
  specs.push(...buildWebToolSpecs(options.webSessions));
  if (options.enableGoal) {
    if (!options.setGoalStatus) {
      throw new Error("Goal tool requires a session goal status setter.");
    }
    specs.push(createGoalToolSpec(options.setGoalStatus));
  }
  return specs;
}
