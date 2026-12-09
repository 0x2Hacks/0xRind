// Read-only list loads on the Agents page go through the management service,
// which itself holds the connection to the Runtime. When that inner
// connection drops for a moment (a window detaching, a service being
// replaced), requests already in flight are rejected with
// EXECUTION_UNCONFIRMED — wording written for possibly-executed turns, not
// for idempotent list reads, and the service reattaches within moments
// anyway. Give these loads one quiet retry before surfacing anything, and
// when a load does fail, describe the drop without borrowing turn wording.
export const TRANSIENT_READ_CODE = "EXECUTION_UNCONFIRMED";

// Runs `load` once and, only when it failed because the Runtime connection
// dropped mid-request, waits briefly (the service's reattach loop retries
// every 250ms) and tries once more. Every other error, a closed page, or a
// management connection that is itself down is returned to the caller as-is:
// genuine outages must keep surfacing, and nothing here is ever retried
// twice. The guards run again after the wait — a page closed or a
// management connection lost while waiting gets the original drop back, not
// a doomed second request.
export async function retryTransientRead(load, { closed = () => false, connected = () => true, delayMs = 400 } = {}) {
  let first;
  try {
    return await load();
  } catch (error) {
    if (error?.code !== TRANSIENT_READ_CODE || closed() || !connected()) throw error;
    first = error;
  }
  await new Promise(resolve => setTimeout(resolve, delayMs));
  if (closed() || !connected()) throw first;
  return await load();
}

// The message the page shows for a failed list load. A dropped Runtime
// connection is stated as such, with the way out; any other failure keeps
// its underlying reason, as before.
export function describeLoadError(prefix, error) {
  return error?.code === TRANSIENT_READ_CODE
    ? prefix + "; the Runtime connection dropped. Press r to refresh."
    : prefix + ": " + String(error?.message || error || "unknown error");
}
