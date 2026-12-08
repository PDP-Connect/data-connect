// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one rule for "the latest read", shared by Home's activity line and the Apps list: a read is something that
 * happened, so a missing time, a value that is not a real date, and a time after `now` are not reads. A read at `now` is.
 * Times are compared as instants, not as text ("…:00Z" and "…:00.100Z", or two UTC offsets, do not order as strings).
 * Nothing else decides which read is newest, so the two surfaces cannot name different ones for the same input.
 */

const WIRE_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * The epoch milliseconds of a wire instant, or null when the text is not one. A wire instant is a full ISO 8601 date
 * and time with `Z` or an offset. `Date.parse` alone would roll an impossible day (2026-02-30) into the next month and
 * so give a made-up value a real place in the order; this refuses it.
 */
export function wireInstantMs(value: string | null | undefined): number | null {
  const match = value ? WIRE_INSTANT.exec(value) : null;
  if (!match) return null;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match.slice(1).map((part) => (part === undefined ? 0 : Number(part))) as [
    number, number, number, number, number, number, number, number,
  ];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const ms = Date.parse(value as string);
  return Number.isNaN(ms) ? null : ms;
}

/** The instant of a read in epoch milliseconds, or null when it is not a read that happened by `now`. */
export function readInstant(value: string | null | undefined, now: number): number | null {
  const ms = wireInstantMs(value);
  return ms === null || ms > now ? null : ms;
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
  const left = wireInstantMs(a) ?? Number.NaN;
  const right = wireInstantMs(b) ?? Number.NaN;
  const known = (value: number) => (Number.isNaN(value) ? Number.NEGATIVE_INFINITY : value);
  return known(right) === known(left) ? 0 : known(right) > known(left) ? 1 : -1;
}
