// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Answers with the current list per id, or with the last one when the current
 * one takes too long.
 *
 * Callers that ask for an id while it is being read share that read, and all
 * callers together start at most `maxReads` at once, so slow reads leave the
 * other database connections free. A call waits as long as it takes only for an
 * id that has no earlier list. A read that fails, fails the callers that still
 * wait for it.
 */
export function createLastKnownList<Row>({
  maxReads,
  patienceMs,
  read,
}: {
  maxReads: number;
  patienceMs: number;
  read: (id: string) => Promise<readonly Row[]>;
}): (ids: readonly string[]) => Promise<readonly Row[]> {
  const last = new Map<string, readonly Row[]>();
  const reading = new Map<string, Promise<void>>();
  const waiting: (() => void)[] = [];
  let reads = 0;

  const readInTurn = async (id: string): Promise<readonly Row[]> => {
    // A read that ends hands its place to the next one, so the count stays.
    if (reads >= maxReads) await new Promise<void>((resolve) => waiting.push(resolve));
    else reads += 1;
    try {
      return await read(id);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else reads -= 1;
    }
  };

  const refresh = (id: string): Promise<void> => {
    const running = reading.get(id);
    if (running) return running;
    const started = (async () => {
      try {
        last.set(id, await readInTurn(id));
      } finally {
        reading.delete(id);
      }
    })();
    reading.set(id, started);
    return started;
  };

  return async (ids) => {
    const wanted = [...new Set(ids)];
    const unknown = wanted.filter((id) => !last.has(id));
    const fresh = Promise.all(wanted.map(refresh));
    // A failure that nobody waits for any more is not an error of this process.
    fresh.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, patienceMs);
    });
    try {
      await Promise.all(unknown.map(refresh));
      await Promise.race([fresh, patience]);
    } finally {
      clearTimeout(timer);
    }
    return wanted.flatMap((id) => last.get(id) ?? []);
  };
}
