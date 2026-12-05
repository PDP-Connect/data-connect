// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one rule for "the latest read", shared by Home's activity line and the Apps list: a read is something that
 * happened, so a missing time, a value that is not a date, and a time after `now` are not reads. A read at `now` is.
 * Times are compared as instants, not as text ("…:00Z" and "…:00.100Z", or two UTC offsets, do not order as strings).
 * Nothing else decides which read is newest, so the two surfaces cannot name different ones for the same input.
 */

/** The instant of a read in epoch milliseconds, or null when it is not a read that happened by `now`. */
export function readInstant(value: string | null | undefined, now: number): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || ms > now ? null : ms;
}

/** The newest read among `items`, by `timeOf`; the first of equal instants wins. Null when none was a read. */
export function newestRead<Item>(
  items: Iterable<Item>,
  timeOf: (item: Item) => string | null | undefined,
  now: number
): { item: Item; at: string; ms: number } | null {
  let newest: { item: Item; at: string; ms: number } | null = null;
  for (const item of items) {
    const at = timeOf(item);
    const ms = readInstant(at, now);
    if (at && ms !== null && (newest === null || ms > newest.ms)) newest = { item, at, ms };
  }
  return newest;
}

/**
 * Orders times newest first by instant, a missing or unparseable time last. For times already chosen as reads (or
 * recorded events), never to choose which read counts: that is `newestRead`'s rule alone.
 */
export function newestFirst(a: string | null | undefined, b: string | null | undefined): number {
  const left = a ? Date.parse(a) : Number.NaN;
  const right = b ? Date.parse(b) : Number.NaN;
  const known = (value: number) => (Number.isNaN(value) ? Number.NEGATIVE_INFINITY : value);
  return known(right) === known(left) ? 0 : known(right) > known(left) ? 1 : -1;
}
