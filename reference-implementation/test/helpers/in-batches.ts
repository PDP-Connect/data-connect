// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Calls `insert` for rows 1 to `total`, a thousand at a time, each call in its own transaction.
 *
 * Use it to fill `records` on PostgreSQL. A row trigger there keeps one count per stream, so every inserted row
 * updates the same count. Within one transaction each update has to pass all the older versions of that count, and
 * the time grows with the square of the rows: 40,000 rows in one statement take about a minute.
 */
export async function inBatches(
  total: number,
  insert: (first: number, last: number) => Promise<unknown>
): Promise<void> {
  const size = 1000;
  for (let first = 1; first <= total; first += size) {
    // biome-ignore lint/performance/noAwaitInLoops: rows keep the order of their numbers.
    await insert(first, Math.min(first + size - 1, total));
  }
}
