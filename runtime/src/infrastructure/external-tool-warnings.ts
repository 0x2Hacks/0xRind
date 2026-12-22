import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExternalToolIssue, ExternalToolIssueActual } from "../domain/external-tools.js";
import { resolveRindHome } from "./paths.js";

/**
 * On-disk reminder that an external tool config file is being rejected.
 *
 * The loader itself never writes. This module publishes what a load found so
 * the problem is visible without opening a session: one small JSON file per
 * rejected config file under `<rind home>/external-tools-warnings/`, written
 * the first time a rejection is seen and again whenever it changes, removed
 * as soon as that config file loads cleanly (or disappears).
 *
 * Everything here is best-effort. A read-only home, a full disk or a race
 * between two sessions may lose one update, never a session start: the
 * stderr line and `rind external-tools check` do not depend on these files.
 */

export const EXTERNAL_TOOLS_WARNINGS_DIRNAME = "external-tools-warnings";

const SCHEMA = 1;

/** One rejected issue as stored: the redacted fields only, no stderr text. */
interface StoredRejection {
  code: string;
  service: string | null;
  tool: string | null;
  expected: string;
  actual: ExternalToolIssueActual | null;
}

export interface ExternalToolsWarningRecord {
  schema: typeof SCHEMA;
  /** The config file the rejections belong to. */
  source: string;
  /** Stable digest of `rejected`; equal digests mean "nothing changed". */
  fingerprint: string;
  /** When this fingerprint was first written. */
  updated_at: string;
  rejected: StoredRejection[];
}

export interface PublishExternalToolWarningsOutcome {
  /** Files written because their content changed. */
  written: number;
  /** Files removed because their config now loads cleanly or is gone. */
  removed: number;
  /** Set when the state directory could not be used; the session is unaffected. */
  error: string | null;
}

export function externalToolWarningsDir(rindHome: string = resolveRindHome()): string {
  return path.join(rindHome, EXTERNAL_TOOLS_WARNINGS_DIRNAME);
}

/** One file per config file, named by a digest of its path. */
export function externalToolWarningsFile(source: string, rindHome: string = resolveRindHome()): string {
  const digest = crypto.createHash("sha256").update(source).digest("hex").slice(0, 32);
  return path.join(externalToolWarningsDir(rindHome), `${digest}.json`);
}

function toStored(issue: ExternalToolIssue): StoredRejection {
  return {
    code: issue.code,
    service: issue.service,
    tool: issue.tool,
    expected: issue.expected,
    actual: issue.actual,
  };
}

/** Digest of the rejected list: stable across sessions, free of time and pids. */
export function fingerprintExternalToolRejections(rejected: readonly ExternalToolIssue[]): string {
  const canonical = rejected.map(issue => [
    issue.code,
    issue.service ?? "",
    issue.tool ?? "",
    issue.expected,
    issue.actual ?? null,
  ]);
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function readRecord(file: string): ExternalToolsWarningRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Partial<ExternalToolsWarningRecord>;
    if (typeof record.source !== "string" || typeof record.fingerprint !== "string") return null;
    return record as ExternalToolsWarningRecord;
  } catch {
    return null;
  }
}

/** Write via a unique sibling, then rename: readers never see a half file. */
function writeAtomic(file: string, data: string): void {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (exc) {
    try {
      fs.unlinkSync(temporary);
    } catch {}
    throw exc;
  }
}

/**
 * Publish one config load.
 *
 * With nothing rejected this only removes files whose config is now clean, so
 * a healthy machine does no IO at all beyond one `stat` of the state directory
 * and never creates it.
 */
export function publishExternalToolWarnings(
  result: { rejected: readonly ExternalToolIssue[]; sources: readonly string[] },
  options?: { rindHome?: string },
): PublishExternalToolWarningsOutcome {
  const outcome: PublishExternalToolWarningsOutcome = { written: 0, removed: 0, error: null };
  const rindHome = options?.rindHome ?? resolveRindHome();
  const dir = externalToolWarningsDir(rindHome);
  const bySource = new Map<string, ExternalToolIssue[]>();
  for (const issue of result.rejected) {
    const list = bySource.get(issue.source);
    if (list) list.push(issue);
    else bySource.set(issue.source, [issue]);
  }
  const clean = new Set(result.sources.filter(source => !bySource.has(source)));
  try {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      // No state directory yet: nothing to remove. It is only created below,
      // and only when something is rejected.
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      const existing = readRecord(file);
      // An unreadable file is left alone: it may belong to another session.
      if (!existing) continue;
      if (bySource.has(existing.source)) continue;
      // Fixed, or the config file itself is gone.
      if (clean.has(existing.source) || !fs.existsSync(existing.source)) {
        try {
          fs.unlinkSync(file);
          outcome.removed += 1;
        } catch {}
      }
    }
    if (bySource.size === 0) return outcome;
    fs.mkdirSync(dir, { recursive: true });
    for (const [source, rejected] of bySource) {
      const file = externalToolWarningsFile(source, rindHome);
      const fingerprint = fingerprintExternalToolRejections(rejected);
      const current = readRecord(file);
      if (current && current.fingerprint === fingerprint) continue;
      const record: ExternalToolsWarningRecord = {
        schema: SCHEMA,
        source,
        fingerprint,
        updated_at: new Date().toISOString(),
        rejected: rejected.map(toStored),
      };
      writeAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
      outcome.written += 1;
    }
  } catch (exc) {
    outcome.error = (exc as Error).message || String(exc);
  }
  return outcome;
}
