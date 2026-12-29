// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure date-filter logic for the Explore canvas — the ONE honest statement of the
 * active time window (THE-LENS Gate 1, date-controls cell).
 *
 * There is exactly ONE date filter in Explore, derived from the URL `(since, until)`
 * pair, rendered as ONE chip, edited by ONE popover. This module owns:
 *   - `dateChipLabel(since, until, now)` — derive the single honest phrase
 *     (sliding `Last 7 days` / growing `Since Jun 12` / fixed `May 1 – May 14` /
 *     empty `Any time`) from the canonical `(since, until)`.
 *   - the local-day ↔ server-ISO edge conversion for a CUSTOM fixed window, so the
 *     boundary never lies about which records it includes.
 *   - reflecting the canonical `(since, until)` back into the From/To inputs.
 *
 * ── THE DAY TIMEZONE (honesty invariant) ──────────────────────────────────────
 * THE-LENS: "all boundaries are the OWNER'S LOCAL timezone… A record's day-grouping
 * in the feed must use the SAME local tz so the filter and the feed agree." The
 * Explore feed groups days in `explore-feed-grouping.ts` with a PINNED, SSR-
 * deterministic day zone (`UTC` today). The filter MUST bucket in the SAME zone or
 * the boundary lies vs. the feed. So `DAY_TZ` here is that one canonical day zone —
 * not the browser's wandering local zone (which SSR cannot see, breaking hydration
 * parity). Every function takes a `timeZone` arg defaulting to `DAY_TZ`, so the one
 * place to flip the canonical day zone (when the feed grouping does) is this const,
 * and tests can pin a zone to assert boundary math deterministically.
 *
 * ── INCLUSIVITY (honesty invariant) ───────────────────────────────────────────
 * The server window is HALF-OPEN: `[sinceMs, untilMs)` (assembler `isWithinWindow`:
 * `ms >= sinceMs` included, `ms >= untilMs` EXCLUDED). So:
 *   - `From = May 1` (inclusive from 00:00:00 local) → `since` = ISO of the START of
 *     May 1 in `DAY_TZ`. `ms >= sinceMs` includes all of May 1 onward. ✓
 *   - `To = May 14` (inclusive THROUGH 23:59:59.999 local) → `until` = ISO of the
 *     START of the NEXT day (May 15) in `DAY_TZ`. Because the upper bound is
 *     exclusive (`ms >= untilMs` excluded), everything strictly before May 15
 *     00:00:00 local — i.e. all of May 14 through 23:59:59.999 — is included. ✓
 * This is the off-by-one the previous `until` had: `Date.parse("2026-05-14")` is
 * UTC midnight at the START of May 14, which EXCLUDED the whole selected end day.
 *
 * Pure; no React, no Next, no client imports. Co-located test: `explore-date.test.ts`.
 */

import { startOfNextZoneDayMs, startOfZoneDayMs, zoneDayOfMs } from "@pdpp/operator-ui/explore/zone-day";
import { personDateWithYear } from "../history/day-cut.ts";
import { sinceForRange } from "./explore-control-state.ts";

/** The canonical day zone — MUST match the feed grouping zone (see module doc). */
export const DAY_TZ = "UTC";

/** The resting Date-chip label (no window). Single source of truth for "no filter". */
export const ANY_TIME_LABEL = "Any time";

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A local calendar day as `{ year, month (1-12), day }`. */
interface CalendarDay {
  day: number;
  month: number;
  year: number;
}

/** Parse a `YYYY-MM-DD` string into a calendar day, or null if it is not one. */
function parseYmd(value: string): CalendarDay | null {
  const m = value.match(YMD_RE);
  if (!m) {
    return null;
  }
  return { day: Number(m[3]), month: Number(m[2]), year: Number(m[1]) };
}

/**
 * The day, in `timeZone`, that contains the instant `ms` — as a calendar day. Uses
 * `Intl.DateTimeFormat` so the zone is explicit and SSR-deterministic (no reliance
 * on the host's `TZ`). The `en-CA` locale yields a `YYYY-MM-DD`-shaped value.
 */
function calendarDayInZone(ms: number, timeZone: string): CalendarDay {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { day: get("day"), month: get("month"), year: get("year") };
}

/**
 * The UTC-epoch ms of the START of a calendar `day` as observed in `timeZone`, and of the day after it.
 * One day function (`zone-day.ts`) serves the picker, the chip, the presets and the chart, so a day is 23 or
 * 25 hours wherever the clocks change and a skipped date still starts where the clocks jumped.
 */
function startOfDayMs(day: CalendarDay, timeZone: string): number {
  return startOfZoneDayMs(formatYmd(day), timeZone);
}

function startOfNextDayMs(day: CalendarDay, timeZone: string): number {
  return startOfNextZoneDayMs(formatYmd(day), timeZone);
}

/** Format a calendar day back to `YYYY-MM-DD`. */
function formatYmd(day: CalendarDay): string {
  const mm = String(day.month).padStart(2, "0");
  const dd = String(day.day).padStart(2, "0");
  return `${day.year}-${mm}-${dd}`;
}

/**
 * Resolve a CUSTOM fixed window from the `From`/`To` date inputs (each `YYYY-MM-DD`
 * in the owner's day zone) into the canonical server `(since, until)` ISO strings.
 *
 *   - `since` = ISO of the START of the `from` day (inclusive lower bound).
 *   - `until` = ISO of the START of the day AFTER `to` (exclusive upper bound = the
 *     whole `to` day is included; see the inclusivity invariant in the module doc).
 *
 * Either endpoint may be empty (open-ended). An empty pair yields empty strings
 * (clear). If both are present and `to < from`, the endpoints are swapped so the
 * window is always well-formed (the UI also guards this, belt-and-suspenders).
 */
export function resolveCustomRange(
  from: string,
  to: string,
  timeZone: string = DAY_TZ
): { since: string; until: string } {
  let fromDay = parseYmd(from);
  let toDay = parseYmd(to);
  if (fromDay && toDay && startOfDayMs(toDay, timeZone) < startOfDayMs(fromDay, timeZone)) {
    [fromDay, toDay] = [toDay, fromDay];
  }
  const since = fromDay ? new Date(startOfDayMs(fromDay, timeZone)).toISOString() : "";
  // Exclusive upper bound = START of the day AFTER `to`.
  const until = toDay ? new Date(startOfNextDayMs(toDay, timeZone)).toISOString() : "";
  return { since, until };
}

/**
 * Reflect the canonical `(since, until)` back into the From/To date inputs (so a
 * preset, a typed `after:`/`before:`, or a reload always shows the resolved range
 * in Custom — Primer's "never hide the resolved range" lesson).
 *
 *   - `from` = the day `since` falls in.
 *   - `to` is the last calendar day before the exclusive end.
 */
export function customRangeInputs(
  since: string,
  until: string,
  timeZone: string = DAY_TZ
): { from: string; to: string } {
  // A bare day ("2026-12-04") is that day in the zone and, as an `until`, the last day included; an instant is read
  // as it is, and an instant `until` is exclusive. The same two readings the chip uses.
  const from = since ? formatYmd(calendarDayInZone(labelInstantMs(since, timeZone), timeZone)) : "";
  const to = until ? formatYmd(calendarDayInZone(inclusiveEndInstantMs(until, timeZone), timeZone)) : "";
  return { from, to };
}

/**
 * Resolve a lifted `after:`/`before:` pair into the canonical `(since, until)` nav
 * delta. Only an endpoint the user actually typed (non-null) overrides the canonical
 * window — the other side is carried forward by the caller (last-write-wins, never
 * stacks). Each typed endpoint goes through the SAME edge conversion the Custom picker
 * uses (`resolveCustomRange` → honest local-day ISO boundaries, inclusive end day), so
 * a typed `after:2026-01-01` and a Custom `From = 2026-01-01` produce the IDENTICAL
 * server `since`. Pure so the canonical-date normalization is one tested place — shared
 * by the in-app commit path AND the URL/SSR/reload normalizer (date-controls cell).
 *
 *   - both null            → `{}` (no date delta; nothing typed)
 *   - `after` typed only   → `{ since }`  (the other endpoint is carried forward)
 *   - `before` typed only  → `{ until }`
 *   - both typed           → `{ since, until }` (a fixed window)
 */
export function dateNavFromLift(
  after: string | null,
  before: string | null,
  timeZone: string = DAY_TZ
): { since?: string; until?: string } {
  if (after === null && before === null) {
    return {};
  }
  const resolved = resolveCustomRange(after ?? "", before ?? "", timeZone);
  const nav: { since?: string; until?: string } = {};
  if (after !== null) {
    nav.since = resolved.since;
  }
  if (before !== null) {
    nav.until = resolved.until;
  }
  return nav;
}

/** "Jun 12" (or with the year when `withYear`) for an instant, in the day zone, in the person's language. */
function monthDayLabel(ms: number, timeZone: string, withYear: boolean, language: string): string {
  return personDateWithYear(zoneDayOfMs(ms, timeZone), language, withYear);
}

/** The calendar year an instant falls in, in the day zone. */
function yearOfMs(ms: number, timeZone: string): number {
  return Number(zoneDayOfMs(ms, timeZone).slice(0, 4));
}

/**
 * Whether the labels of a date range carry the year: when its ends fall in different years ("Jan 1" a year apart must
 * not read as one day), or when either end is not in the current year (a date with no year reads as this year's).
 * The chip and the chart caption both come through here, so they use the same words.
 */
function labelsCarryYear(endsMs: readonly number[], nowMs: number, timeZone: string): boolean {
  const currentYear = yearOfMs(nowMs, timeZone);
  return endsMs.some((ms) => yearOfMs(ms, timeZone) !== currentYear);
}

/** The instant a `since`/`until` value stands for: a bare day ("2021-04-03") is that day in the zone, anything else is an instant. */
function labelInstantMs(value: string, timeZone: string): number {
  return YMD_RE.test(value) ? startOfZoneDayMs(value, timeZone) : Date.parse(value);
}

/** An instant inside the last day a window holds: `until` is exclusive as an instant and inclusive as a bare day. */
function inclusiveEndInstantMs(until: string, timeZone: string): number {
  const end = labelInstantMs(until, timeZone);
  if (YMD_RE.test(until)) return end;
  const day = calendarDayInZone(end, timeZone);
  if (end !== startOfDayMs(day, timeZone)) return end;
  // A whole date can be skipped. Walk calendar dates until one starts before the bound.
  let date = day.day;
  let previous: number;
  do {
    date -= 1;
    const written = new Date(Date.UTC(day.year, day.month - 1, date)).toISOString().slice(0, 10);
    previous = startOfZoneDayMs(written, timeZone);
  } while (previous >= end);
  return previous;
}

/** Whether `since` is a relative-preset `since` whose end is "now" (a sliding window). */
function matchSlidingPreset(since: string, nowMs: number, timeZone: string): string | null {
  if (since === sinceForRange("today", nowMs, timeZone)) {
    return "Today";
  }
  if (since === sinceForRange("7d", nowMs, timeZone)) {
    return "Last 7 days";
  }
  if (since === sinceForRange("30d", nowMs, timeZone)) {
    return "Last 30 days";
  }
  return null;
}

/**
 * Derive the ONE honest chip phrase from the canonical `(since, until)`.
 *
 *   - empty `(since, until)`              → `Any time`
 *   - sliding preset (since matches a     → `Today` / `Last 7 days` / `Last 30 days`
 *     relative range, until empty)          (end behavior = NOW; reads as sliding)
 *   - growing (since set, until empty,    → `Since Jun 12`
 *     not a preset)                          (anchored start, still growing to now)
 *   - fixed window (both set)             → `May 1 – May 14` (inclusive end day)
 *
 * `now` lets the sliding-preset match + tests pin the clock.
 * `timeZone` keeps the rendered dates in the zone the window is cut in; `language` is the person's own.
 */
export function dateChipLabel(
  since: string,
  until: string,
  now: number,
  timeZone: string,
  language: string
): string {
  if (!(since || until)) {
    return ANY_TIME_LABEL;
  }
  // Fixed window: both ends set. Render the INCLUSIVE end day (until is exclusive).
  if (since && until) {
    const sinceMs = labelInstantMs(since, timeZone);
    const lastMs = inclusiveEndInstantMs(until, timeZone);
    const withYear = labelsCarryYear([sinceMs, lastMs], now, timeZone);
    const first = monthDayLabel(sinceMs, timeZone, withYear, language);
    // One whole day reads as that day, not as "Dec 4 – Dec 4". (Compared by day: "Jan 1" a year apart is two days.)
    return zoneDayOfMs(sinceMs, timeZone) === zoneDayOfMs(lastMs, timeZone)
      ? first
      : `${first} – ${monthDayLabel(lastMs, timeZone, withYear, language)}`;
  }
  // Until-only (no since): everything up to the inclusive end day.
  if (!since && until) {
    const lastMs = inclusiveEndInstantMs(until, timeZone);
    return `Until ${monthDayLabel(lastMs, timeZone, labelsCarryYear([lastMs], now, timeZone), language)}`;
  }
  // Since-only: a sliding preset reads by its rolling name; otherwise it is growing.
  const preset = matchSlidingPreset(since, now, timeZone);
  if (preset) {
    return preset;
  }
  const sinceMs = labelInstantMs(since, timeZone);
  return `Since ${monthDayLabel(sinceMs, timeZone, labelsCarryYear([sinceMs], now, timeZone), language)}`;
}
