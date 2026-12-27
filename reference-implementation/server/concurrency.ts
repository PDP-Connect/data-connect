// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs work handed over from anywhere, at most `limit` pieces at a time. Each caller of the returned function gets a
 * line of its own. Work in one line starts in the order it came, and the lines that wait are served in turn, so a
 * line with one piece does not wait for all of a line with hundreds.
 */
export function createTurns(limit: number): () => <T>(work: () => Promise<T>) => Promise<T> {
  /** The lines in which work waits, the one to serve next first. */
  const waiting: (() => void)[][] = [];
  let running = 0;
  const handOver = () => {
    const line = waiting.shift();
    const start = line?.shift();
    if (line && line.length > 0) waiting.push(line);
    // The one that ends hands its place over, so `running` stays as it is.
    if (start) start();
    else running -= 1;
  };
  return () => {
    const line: (() => void)[] = [];
    return async (work) => {
      if (running >= limit) {
        await new Promise<void>((resolve) => {
          if (line.push(resolve) === 1) waiting.push(line);
        });
      } else {
        running += 1;
      }
      try {
        return await work();
      } finally {
        handOver();
      }
    };
  };
}

/**
 * Bounded parallel map. Preserves input order in the output, runs at most
 * `limit` workers at a time, and exposes an in-flight counter via the optional
 * `onInFlightChange` hook so tests can prove the bound holds.
 *
 * Intentionally minimal: no dependency, no early-exit semantics, no
 * AbortSignal. Failures reject after in-flight/pending read work drains, using
 * the lowest input-index failure so callers keep deterministic serial-style
 * error selection even though the reads overlap.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  options: { readonly onInFlightChange?: (inFlight: number) => void } = {}
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const effectiveLimit = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  const errors = new Array<unknown>(items.length);
  const hasError = new Array<boolean>(items.length).fill(false);
  let nextIndex = 0;
  let inFlight = 0;
  const onChange = options.onInFlightChange;
  const runOne = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      inFlight += 1;
      onChange?.(inFlight);
      const item = items[index] as T;
      try {
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        results[index] = await worker(item, index);
      } catch (err) {
        errors[index] = err;
        hasError[index] = true;
      } finally {
        inFlight -= 1;
        onChange?.(inFlight);
      }
    }
  };
  const workers: Promise<void>[] = [];
  for (let i = 0; i < effectiveLimit; i += 1) {
    workers.push(runOne());
  }
  await Promise.all(workers);
  for (let index = 0; index < errors.length; index += 1) {
    if (hasError[index]) {
      throw errors[index];
    }
  }
  return results;
}
