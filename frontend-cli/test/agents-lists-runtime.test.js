// End-to-end against a real Runtime host: a list read whose socket dies
// under it is rejected with EXECUTION_UNCONFIRMED (the wording that used to
// reach the Agents board), and the one quiet retry from agents-lists.js
// succeeds on the reattached client — the same closure-variable pattern the
// page itself relies on when the management service reattaches. The
// reattached client is connected up front and swapped in synchronously
// after the drop, so the probe has no timing dependence.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startSharedServer } from "../../runtime/dist/client/shared-server.js";
import { connectSharedRuntime } from "../../runtime/dist/client/shared-runtime.js";
import { retryTransientRead } from "../lib/agents-lists.js";
import { removeRindHome } from "./helpers/rind-home.js";

test("an in-flight read that dies with the Runtime connection is retried once against a reattached client", { timeout: 20000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "rind-lists-runtime-"));
  const options = { rindHome: home, repoRoot: fileURLToPath(new URL("../..", import.meta.url)) };
  const host = await startSharedServer(options);
  let client = await connectSharedRuntime({ home, start: false });
  const revived = await connectSharedRuntime({ home, start: false });
  t.after(async () => { client?.close(); revived.close(); await host.close(); await rm(home, { recursive: true, force: true }); await removeRindHome(home); });

  // The page's loaders read the closure variable, so a reattached client is
  // picked up by the pending retry thunk; mirror that here.
  const transientRead = load => retryTransientRead(load, { delayMs: 400 });

  const retried = transientRead(() => client.request("runtime/sessions"));
  client.close();      // same tick: the request is in flight and the socket dies under it
  client = revived;    // the reattached client takes over, as the service does
  const sessions = await retried;
  assert.ok(Array.isArray(sessions.sessions), "the retry lands on the reattached client");
});
