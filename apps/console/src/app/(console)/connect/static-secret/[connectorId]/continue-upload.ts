// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What keeps a long upload going: the connection comes back, and the screen stays on. */

/** About two minutes in all: a phone that changes networks, or a server that restarts. */
const WAITS_MS = [500, 1000, 2000, 5000, 10_000, 20_000, 30_000, 30_000, 30_000];

/** No server behind the page or a proxy, or a server that still holds the part it was receiving. */
const COMES_BACK = ["server_away", "reference_starting", "reference_unreachable", "upload_busy"];

function connectionWasLost(error: unknown): boolean {
  return error instanceof TypeError || COMES_BACK.includes((error as { code?: string }).code ?? "");
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, milliseconds);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** A busy reply means the server refused the begin before it wrote a receipt. */
export async function retryBusyUpload<T>(begin: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const waits = [100, 250, 500];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await begin(); }
    catch (error) {
      const delay = waits[attempt];
      if (delay === undefined || (error as { code?: string }).code !== "upload_busy") throw error;
      await wait(delay, signal);
    }
  }
}

/** A phone takes the connection away from a browser in the background. Trying there only uses up the tries. */
function pageInFront(signal: AbortSignal): Promise<void> {
  if (typeof document === "undefined" || document.visibilityState !== "hidden") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const settle = () => {
      if (!signal.aborted && document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", settle);
      signal.removeEventListener("abort", settle);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    document.addEventListener("visibilitychange", settle);
    signal.addEventListener("abort", settle);
  });
}

/**
 * Send one part, again when the connection is lost. The part can have arrived although its answer did not. Then the
 * server refuses the second one, because it has moved on, and its own progress is the answer.
 */
export async function continueAfterLostConnection<T>({ send, read, signal, waits = WAITS_MS }: {
  readonly send: () => Promise<T>;
  readonly read: () => Promise<T>;
  readonly signal: AbortSignal;
  readonly waits?: readonly number[];
}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      signal.throwIfAborted();
      const code = (error as { code?: string }).code;
      if (attempt > 0 && code === "upload_offset_mismatch") return read();
      if (!connectionWasLost(error) || attempt >= waits.length) throw error;
      await wait(waits[attempt]!, signal);
      await pageInFront(signal);
    }
  }
}

/** Keep the screen on until the returned function runs. A browser without this ability changes nothing. */
export function keepScreenOn(): () => void {
  let ended = false;
  let lock: WakeLockSentinel | undefined;
  async function ask() {
    if (ended || document.visibilityState !== "visible") return;
    try {
      const given = await navigator.wakeLock?.request("screen");
      if (ended) await given?.release();
      else lock = given;
    } catch {
      // A phone that saves its battery may refuse. The upload goes on, and continues after an interruption.
    }
  }
  // The browser drops the lock when the page is hidden.
  const again = () => { void ask(); };
  document.addEventListener("visibilitychange", again);
  void ask();
  return () => {
    ended = true;
    document.removeEventListener("visibilitychange", again);
    void lock?.release().catch(() => undefined);
  };
}
