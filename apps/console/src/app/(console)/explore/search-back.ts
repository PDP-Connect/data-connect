// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Newest first" searches back in steps: one request looks at a fixed number of records. This is the loop that asks for
 * the next step until something is found or everything was looked at. It has no React and no clock of its own.
 */

export interface SearchBackStep {
  /** Records this step added to the screen. */
  added: number;
  cursor: string;
  /** The date it got to; null when the screen is full or everything was looked at. */
  searchedBackTo: string | null;
  tookMs: number;
}

export interface SearchBackLoop {
  cursor: string;
  onStep: (step: SearchBackStep) => void;
  /** "next" starts a new screen after the cursor, "fill" goes on with its unfinished one. */
  read: "fill" | "next";
  signal: AbortSignal;
  step: (cursor: string, read: "fill" | "next") => Promise<SearchBackStep>;
  /** How long the request before this loop took. */
  tookMs: number;
  /** Resolves after this many milliseconds, or at once when stopped. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Resolves when the page is on screen, or at once when stopped. */
  whenVisible: (signal: AbortSignal) => Promise<void>;
}

/**
 * One request at a time. Before each there is a pause as long as the one before it took, so one search uses at
 * most half of the server's time. A hidden page asks for nothing. Returns the last step, or null when it was stopped.
 */
export async function searchBack(loop: SearchBackLoop): Promise<SearchBackStep | null> {
  const { signal } = loop;
  let { cursor, read, tookMs } = loop;
  for (;;) {
    // biome-ignore-start lint/performance/noAwaitInLoops: one request at a time is the point.
    await loop.wait(tookMs, signal);
    await loop.whenVisible(signal);
    if (signal.aborted) return null;
    const step = await loop.step(cursor, read);
    // biome-ignore-end lint/performance/noAwaitInLoops: one request at a time is the point.
    if (signal.aborted) return null;
    loop.onStep(step);
    if (step.added > 0 || step.searchedBackTo === null) return step;
    ({ cursor, tookMs } = step);
    read = "fill";
  }
}

export function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

export function whenPageVisible(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || document.visibilityState === "visible") return resolve();
    function check() {
      if (!signal.aborted && document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", check);
      signal.removeEventListener("abort", check);
      resolve();
    }
    document.addEventListener("visibilitychange", check);
    signal.addEventListener("abort", check);
  });
}
