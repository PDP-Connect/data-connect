// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Answers with the current list per id, or with the last one when the current
 * one takes too long.
 *
 * Callers that ask for an id while it is being read share that read, so a slow
 * read holds one database connection however many callers there are. The first
 * call for an id waits for its read, because there is no earlier list. A read
 * that fails, fails the callers that still wait for it.
 */
export function createLastKnownList<Row>({
  patienceMs,
  read,
}: {
  patienceMs: number;
  read: (id: string) => Promise<readonly Row[]>;
}): (ids: readonly string[]) => Promise<readonly Row[]> {
  const last = new Map<string, readonly Row[]>();
  const reading = new Map<string, Promise<void>>();

  const refresh = (id: string): Promise<void> => {
    const running = reading.get(id);
    if (running) return running;
    const started = (async () => {
      try {
        last.set(id, await read(id));
      } finally {
        reading.delete(id);
      }
    })();
    reading.set(id, started);
    return started;
  };

  return async (ids) => {
    const wanted = [...new Set(ids)];
    const fresh = Promise.all(wanted.map(refresh));
    if (wanted.every((id) => last.has(id))) {
      let timer: NodeJS.Timeout | undefined;
      const patience = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, patienceMs);
      });
      try {
        await Promise.race([fresh, patience]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      await fresh;
    }
    return wanted.flatMap((id) => last.get(id) ?? []);
  };
}
