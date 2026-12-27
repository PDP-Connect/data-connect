// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Observe first, then read: an event between listener registration and the first read is not lost. */
export function waitForFixtureSnapshot<T>(
  read: () => T | null,
  subscribe: (notify: () => void) => () => void,
  matches: (snapshot: T) => boolean,
  signal: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    let unsubscribe: (() => void) | undefined;
    let active = true;
    const close = () => {
      active = false;
      signal.removeEventListener("abort", abort);
      unsubscribe?.();
    };
    const abort = () => {
      close();
      // Without this a wait that never ends says only that the test timed out.
      console.error(`the wait ended at this status: ${JSON.stringify(read())}`);
      reject(signal.reason);
    };
    const observe = () => {
      if (!active) return;
      try {
        const snapshot = read();
        if (snapshot === null || !matches(snapshot)) return;
        close();
        resolve(snapshot);
      } catch (error) {
        close();
        reject(error);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      unsubscribe = subscribe(observe);
    } catch (error) {
      close();
      reject(error);
      return;
    }
    if (active) observe();
    else unsubscribe();
  });
}
