/**
 * Structured outcome of loading external tool config files.
 *
 * A rejected config must be visible where the damage happens: inside the
 * session, in a small on-disk state file and through `rind external-tools
 * check`. Those surfaces all carry `ExternalToolIssue`, so `actual` is a
 * closed whitelist of safe metadata. The offending value's own text never
 * leaves the loader: no `env`, `command`, `args`, `base_url`, `auth_env`
 * values and no `instructions`/`description` content.
 */

/**
 * - "rejected": part of the config did not take effect.
 * - "note": expected behaviour, not a failure (a directory-gated slot that
 *   does not match this workspace, or ancestor discovery hitting its depth
 *   cap). Notes never fail `rind external-tools check` and never raise the
 *   in-session notice.
 */
export type ExternalToolIssueKind = "rejected" | "note";

/** Safe metadata about the offending value (never the value's own text). */
export type ExternalToolIssueActual =
  | { kind: "version"; value: number }
  | { kind: "type"; value: string }
  | { kind: "length"; value: number; limit: number }
  | { kind: "identifier"; value: string }
  | { kind: "error"; value: string };

export interface ExternalToolIssue {
  kind: ExternalToolIssueKind;
  /** Stable machine-readable code, e.g. "file_version", "tool_description_too_long". */
  code: string;
  /** Config file the issue belongs to; "" only for the discovery depth cap. */
  source: string;
  /** Service name when the issue is about a service or one of its tools. */
  service: string | null;
  /** Tool name when the issue is about a single tool. */
  tool: string | null;
  /** What the config must satisfy. */
  expected: string;
  /** Redacted metadata about the offending value. */
  actual: ExternalToolIssueActual | null;
  /** The exact stderr line: `warnings[i]`. */
  message: string;
}

// Identifiers are the only free text an issue may carry: short and plain.
const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Returns `value` when it is a short plain identifier, else `null`. */
export function safeIssueIdentifier(value: unknown): string | null {
  return typeof value === "string" && SAFE_IDENTIFIER_RE.test(value) ? value : null;
}

/** JSON-level type name of `value` ("array" and "null" are distinguished). */
export function issueTypeName(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/**
 * Whether two rejected lists say the same thing. Compares only the stable,
 * redacted fields, so a re-check that re-reads an unchanged config produces
 * "same" and the session notice keeps its exact bytes.
 */
export function sameExternalToolRejections(
  a: readonly ExternalToolIssue[],
  b: readonly ExternalToolIssue[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((issue, index) => {
    const other = b[index]!;
    return (
      issue.code === other.code &&
      issue.source === other.source &&
      issue.service === other.service &&
      issue.tool === other.tool &&
      issue.expected === other.expected &&
      JSON.stringify(issue.actual) === JSON.stringify(other.actual)
    );
  });
}
