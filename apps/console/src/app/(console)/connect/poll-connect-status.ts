// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
const INTERVAL_MS = 5000;
const MAX_DELAY_MS = 30_000;
const ATTEMPT_MS = 10 * 60 * 1000;
const REQUEST_MS = 15_000;

interface Visibility {
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
  visibilityState: string;
}

/** One awaited status read owns the next timeout; no tick can queue behind it. */
export function startConnectPolling<T>({
  read,
  onStatus,
  onError,
  visibility,
}: {
  read: (signal: AbortSignal) => Promise<T>;
  onStatus: (status: T) => boolean;
  /** Return "stop" to end polling (the failure cannot recover by asking again). */
  onError: (error: unknown) => "stop" | undefined;
  visibility: Visibility;
}): () => void {
  const started = Date.now();
  let stopped = false;
  let inFlight = false;
  let delay = INTERVAL_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let abandoned: AbortController | undefined;

  function stop() {
    stopped = true;
    clearTimeout(timer);
    controller?.abort();
    visibility.removeEventListener("visibilitychange", changed);
  }
  function schedule() {
    if (!stopped && visibility.visibilityState === "visible") {
      timer = setTimeout(poll, delay);
    }
  }
  async function poll() {
    if (stopped || inFlight || visibility.visibilityState !== "visible") {
      return;
    }
    if (Date.now() - started >= ATTEMPT_MS) {
      stop();
      return;
    }
    inFlight = true;
    const at = Date.now();
    const mine = new AbortController();
    controller = mine;
    const deadline = setTimeout(() => mine.abort(), REQUEST_MS);
    try {
      const status = await read(mine.signal);
      if (stopped || abandoned === mine) {
        return;
      }
      if (!onStatus(status)) {
        stop();
        return;
      }
      delay = Math.min(MAX_DELAY_MS, Math.max(INTERVAL_MS, (Date.now() - at) * 2));
    } catch (error) {
      if (stopped || abandoned === mine) {
        return;
      }
      if (onError(error) === "stop") {
        stop();
        return;
      }
      delay = Math.min(MAX_DELAY_MS, Math.max(delay * 2, (Date.now() - at) * 2));
    } finally {
      clearTimeout(deadline);
      inFlight = false;
      schedule();
    }
  }
  async function changed() {
    clearTimeout(timer);
    if (visibility.visibilityState === "visible") {
      await poll();
    } else if (inFlight) {
      // A hidden page takes no answer: cancel the read and drop whatever it returns.
      abandoned = controller;
      controller?.abort();
    }
  }
  visibility.addEventListener("visibilitychange", changed);
  schedule();
  return stop;
}
