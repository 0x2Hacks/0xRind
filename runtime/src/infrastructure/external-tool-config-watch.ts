import fs from "node:fs";
import type { ExternalToolIssue } from "../domain/external-tools.js";
import type { ExternalToolSourceStamp, LoadedExternalToolConfig } from "./external-tool-config.js";

/**
 * Re-check of an external tool config that was already rejected.
 *
 * A session loads the config once, when its container is built. A long-lived
 * session would otherwise keep showing a notice long after the user fixed the
 * file (or never learn that it changed). Before each turn, a session that has
 * an active notice stats the files the load consulted; only when one of them
 * changed does it load again.
 *
 * A session whose config loaded cleanly never gets here, so the normal path
 * does no extra IO.
 */

export const EXTERNAL_TOOLS_RECHECK_TIMEOUT_MS = 2_000;

export interface ExternalToolConfigWatchOptions {
  /** The files the first load consulted, with their stamps at that moment. */
  sourceStamps: Readonly<Record<string, ExternalToolSourceStamp>>;
  /** Loads the config again exactly the way the session does (synchronous). */
  reload: () => LoadedExternalToolConfig;
  /** Runs after every real reload: stderr and the per-source state file. */
  onReload?: (loaded: LoadedExternalToolConfig) => void;
  /** Upper bound for the stat round; a hung network mount must not stall the turn. */
  timeoutMs?: number;
  stat?: (file: string) => Promise<fs.Stats>;
}

export interface ExternalToolRecheck {
  /**
   * The rejected list after a reload. `null` when nothing changed or the
   * check could not tell (timeout, stat or reload failure): keep the notice.
   */
  rejected: readonly ExternalToolIssue[] | null;
}

export interface ExternalToolConfigWatch {
  check(): Promise<ExternalToolRecheck>;
}

function sameStamp(stats: fs.Stats, stamp: ExternalToolSourceStamp | undefined): boolean {
  return (
    stamp !== undefined &&
    stats.mtimeMs === stamp.mtimeMs &&
    stats.ctimeMs === stamp.ctimeMs &&
    stats.size === stamp.size
  );
}

const TIMED_OUT = Symbol("timed out");

export function createExternalToolConfigWatch(options: ExternalToolConfigWatchOptions): ExternalToolConfigWatch {
  const stat = options.stat ?? (file => fs.promises.stat(file));
  const timeoutMs = options.timeoutMs ?? EXTERNAL_TOOLS_RECHECK_TIMEOUT_MS;
  let stamps: Readonly<Record<string, ExternalToolSourceStamp>> = { ...options.sourceStamps };
  return {
    async check(): Promise<ExternalToolRecheck> {
      const files = Object.keys(stamps);
      if (files.length === 0) return { rejected: null };
      let results: PromiseSettledResult<fs.Stats>[] | typeof TIMED_OUT;
      let timer: NodeJS.Timeout | undefined;
      try {
        results = await Promise.race([
          Promise.allSettled(files.map(file => stat(file))),
          new Promise<typeof TIMED_OUT>(resolve => {
            // Deliberately not unref'd: the timeout must fire even when this
            // timer is the only thing keeping the event loop alive.
            timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
          }),
        ]);
      } catch {
        return { rejected: null };
      } finally {
        // Whichever way the race ends, the timer has done its job: a check that
        // stat answered must not keep the process (or a test) up until it fires.
        clearTimeout(timer);
      }
      if (results === TIMED_OUT) return { rejected: null };
      // A file that vanished is a change too: its rejections should go away.
      const changed = results.some(
        (result, index) => result.status !== "fulfilled" || !sameStamp(result.value, stamps[files[index]!]),
      );
      if (!changed) return { rejected: null };
      let loaded: LoadedExternalToolConfig;
      try {
        loaded = options.reload();
      } catch {
        return { rejected: null };
      }
      // The reload just read every file: its own stamps are the new baseline.
      stamps = loaded.sourceStamps;
      try {
        options.onReload?.(loaded);
      } catch {}
      return { rejected: loaded.rejected };
    },
  };
}
