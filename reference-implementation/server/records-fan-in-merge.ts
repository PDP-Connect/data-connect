// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The k-way merge behind a multi-connection read (PDPP Core §8 List records).
 *
 * A read over several connections of one stream is one ordered list. Each
 * connection is read in its own order into a buffer, and this module takes
 * heads from the buffers in global order. It does no I/O and knows nothing
 * about engines or tokens: the order comes from a `FanInKeyRanker`, which
 * ranks sort keys exactly as the engine's own per-connection ORDER BY does.
 *
 * Global order is (sort value, connection index, primary key, input position),
 * in the requested direction for the first three (Core §8 "Stable sort"). A
 * stream without a sort field has one sort value, so its list goes connection
 * by connection. The order of these parts is defined here once for every
 * engine; each connection's own order is (sort value, primary key).
 *
 * A connection that may hold rows beyond its buffer contributes a blocking
 * frontier: once its buffer is used up, nothing ranked after that frontier is
 * taken, because its next row is unknown and may rank before any other head.
 * Each connection is consumed strictly in its own order, so on an unchanged
 * dataset no row is taken twice or skipped.
 */

export type FanInOrder = "ASC" | "DESC";

/**
 * One key's place in the engine's per-connection ORDER BY: `value` by the sort
 * value alone, `key` by the sort value and the primary key. Equals share a rank.
 */
export interface FanInKeyRank {
  key: number;
  value: number;
}

/**
 * Engine comparator. Returns one rank per key, aligned with `keys`, such that
 * a lower rank comes first for `order`. Keys are the engine's own sort
 * positions; this module never looks inside them.
 */
export type FanInKeyRanker = (keys: readonly unknown[], order: FanInOrder) => Promise<FanInKeyRank[]>;

/** A sort key and the canonical index of the connection it belongs to. */
export interface FanInRowKey {
  binding: number;
  key: unknown;
}

export interface FanInLocalRow<R> {
  key: unknown;
  record: R;
}

/**
 * One connection's buffered rows in its own order. `hasMore` when the
 * connection may hold rows after them; `frontier` is the key up to which every
 * row of the connection has been returned or passed over (defaults to the key
 * of the last row).
 */
export interface FanInLocalRows<R> {
  frontier?: unknown;
  hasMore: boolean;
  rows: FanInLocalRow<R>[];
}

/** Dense ranks of `keys` under `compare`: equal keys share a rank. For synchronous engine comparators. */
export function denseRanks(keys: readonly unknown[], compare: (left: unknown, right: unknown) => number): number[] {
  const sorted = keys.map((key, index) => ({ index, key })).sort((left, right) => compare(left.key, right.key));
  const ranks = new Array<number>(keys.length);
  let rank = 0;
  sorted.forEach((entry, position) => {
    const previous = sorted[position - 1];
    if (previous && compare(previous.key, entry.key) !== 0) {
      rank += 1;
    }
    ranks[entry.index] = rank;
  });
  return ranks;
}

/** Global ranks of `entries`, aligned with them. */
export async function rankFanInEntries(
  entries: readonly FanInRowKey[],
  rankKeys: FanInKeyRanker,
  order: FanInOrder
): Promise<number[]> {
  const keyRanks = await rankKeys(
    entries.map((entry) => entry.key),
    order
  );
  const direction = order === "ASC" ? 1 : -1;
  const sorted = entries
    .map((entry, index) => ({ binding: entry.binding, index, rank: keyRanks[index] ?? { key: 0, value: 0 } }))
    .sort(
      (left, right) =>
        left.rank.value - right.rank.value ||
        (left.binding - right.binding) * direction ||
        left.rank.key - right.rank.key ||
        left.index - right.index
    );
  const ranks = new Array<number>(entries.length);
  sorted.forEach(({ index }, rank) => {
    ranks[index] = rank;
  });
  return ranks;
}

export function fanInFrontier<R>(page: FanInLocalRows<R>): unknown {
  return page.frontier === undefined ? (page.rows.at(-1)?.key ?? null) : page.frontier;
}

export interface FanInMergeResult<R> {
  /** Rows taken from each connection's buffer; always a prefix of it. */
  consumed: number[];
  emitted: Array<{ binding: number; row: FanInLocalRow<R> }>;
}

/** Take up to `capacity` heads in global order, stopping at a blocking frontier. */
export async function mergeFanInHeads<R>(
  pages: readonly FanInLocalRows<R>[],
  capacity: number,
  rankKeys: FanInKeyRanker,
  order: FanInOrder
): Promise<FanInMergeResult<R>> {
  const entries: FanInRowKey[] = [];
  pages.forEach((page, binding) => {
    for (const row of page.rows) {
      entries.push({ binding, key: row.key });
    }
  });
  const blockingIndex = pages.map((page, binding) => {
    if (!page.hasMore) {
      return -1;
    }
    entries.push({ binding, key: fanInFrontier(page) });
    return entries.length - 1;
  });
  const ranks = await rankFanInEntries(entries, rankKeys, order);
  let next = 0;
  const rowRanks = pages.map((page) =>
    page.rows.map(() => {
      const rank = ranks[next] ?? 0;
      next += 1;
      return rank;
    })
  );
  const consumed = pages.map(() => 0);
  const emitted: Array<{ binding: number; row: FanInLocalRow<R> }> = [];
  while (emitted.length < capacity) {
    let best = -1;
    let bestRank = Number.POSITIVE_INFINITY;
    let blocked = false;
    rowRanks.forEach((rowRank, binding) => {
      const blocking = blockingIndex[binding] ?? -1;
      let head = rowRank[consumed[binding] ?? 0];
      let isBlocking = false;
      if (head === undefined && blocking >= 0) {
        head = ranks[blocking];
        isBlocking = true;
      }
      if (head !== undefined && head < bestRank) {
        best = binding;
        bestRank = head;
        blocked = isBlocking;
      }
    });
    const row = blocked ? undefined : pages[best]?.rows[consumed[best] ?? 0];
    if (!row) {
      break;
    }
    emitted.push({ binding: best, row });
    consumed[best] = (consumed[best] ?? 0) + 1;
  }
  return { consumed, emitted };
}

/**
 * The key each connection resumes after, once the merge took `consumed[i]`
 * rows from its buffer: after everything it examined when the whole buffer
 * was taken (its frontier may lie past rows it filtered out), else after the
 * last row taken. `previous` holds when nothing moved.
 */
export function fanInResumeKeys<R>(
  pages: readonly FanInLocalRows<R>[],
  consumed: readonly number[],
  previous: readonly unknown[]
): unknown[] {
  return pages.map((page, index) => {
    const count = consumed[index] ?? 0;
    const key = count === page.rows.length ? fanInFrontier(page) : page.rows[count - 1]?.key;
    return key ?? previous[index] ?? null;
  });
}

export function fanInHasMore<R>(pages: readonly FanInLocalRows<R>[], consumed: readonly number[]): boolean {
  return pages.some((page, index) => page.hasMore || (consumed[index] ?? 0) < page.rows.length);
}

/**
 * Drop the prefix of one connection's buffer that ranks behind `at` (rows a
 * concurrent write placed behind the last emitted row) and refill the buffer
 * when that empties it, so the merge never picks a head while this
 * connection's next row is unknown. `refetch(after)` reads the connection's
 * next buffer strictly after the key `after`.
 *
 * Returns the buffer to merge and the key of the last row passed over, from
 * which the connection resumes. Only rows ranked behind `at` are passed over;
 * they can never be emitted later. When `rounds` run out, the connection
 * blocks at the last row it passed over, so this page emits nothing ranked
 * after it and the next page resumes from there.
 */
export async function passOverBehindCursor<R>(
  page: FanInLocalRows<R>,
  index: number,
  at: FanInRowKey,
  refetch: (after: unknown) => Promise<FanInLocalRows<R>>,
  rankKeys: FanInKeyRanker,
  order: FanInOrder,
  rounds: number
): Promise<{ page: FanInLocalRows<R>; passed?: unknown }> {
  let current = page;
  let passed: { key: unknown } | null = null;
  for (let round = 1; ; round += 1) {
    const entries: FanInRowKey[] = current.rows.map((row) => ({ binding: index, key: row.key }));
    entries.push(at);
    const ranks = await rankFanInEntries(entries, rankKeys, order);
    const atRank = ranks.at(-1) ?? -1;
    let behind = 0;
    while (behind < current.rows.length && (ranks[behind] ?? 0) < atRank) {
      behind += 1;
    }
    if (behind === 0) {
      return passed ? { page: current, passed: passed.key } : { page: current };
    }
    const lastBehind = current.rows[behind - 1] as FanInLocalRow<R>;
    passed = { key: lastBehind.key };
    if (behind < current.rows.length || !current.hasMore) {
      return { page: { ...current, rows: current.rows.slice(behind) }, passed: passed.key };
    }
    if (round >= rounds) {
      // Every row ranked so far was behind the cursor and more may follow:
      // block at the last of them rather than at rows not yet ranked.
      return { page: { frontier: lastBehind.key, hasMore: true, rows: [] }, passed: passed.key };
    }
    current = await refetch(passed.key);
  }
}
