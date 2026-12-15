// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure feed-grouping logic for the Explore canvas.
 *
 * Extracted into a standalone module (no React, no "use client") so that
 * node:test suites can import and exercise it directly without pulling in
 * the full client component tree.
 *
 * Consumers: explore-canvas.tsx (rendering) + explore-feed-grouping.test.ts
 */

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { groupDateFallbackRuns, type FeedRowItem, type KindLabeler } from "./explore-presentation.ts";
import { personDayHeading, relativeDayWord } from "../history/day-cut.ts";
import { calendarDayAt, orderRecordsByDay, recordCalendarDay, recordTimeValue, type ViewerTimeZone } from "./record-calendar-day.ts";

// ─── Day label ───────────────────────────────────────────────────────────────

export const MS_PER_DAY = 86_400_000;

/**
 * Human-readable day label with localized relative names for nearby days.
 *
 * - "Today"     — if `day` matches today in the viewer’s zone
 * - "Yesterday" — if `day` matches yesterday in the viewer’s zone
 * - "Tomorrow"  — if `day` matches tomorrow in the viewer’s zone (future groups)
 * - "Thursday, June 19" (full weekday, month and date, in the person's language) — any other day in
 *   the current year; another year adds the year ("Thursday, June 19, 2025"), so a multi-year
 *   corpus is never ambiguous.
 * - "Undated"   — for empty or unparseable day strings
 *
 * The `nowMs` parameter (default `Date.now()`) lets tests pin the clock.
 */
export function dayLabel(day: string, nowMs: number, offset: ViewerTimeZone, language: string): string {
  if (!day) {
    return "Undated";
  }
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms)) {
    return "Undated";
  }
  const todayKeyValue = todayKey(nowMs, offset);
  const today = Date.parse(`${todayKeyValue}T00:00:00Z`);
  const yesterdayKey = calendarDayAt(today - MS_PER_DAY, 0);
  const tomorrowKey = calendarDayAt(today + MS_PER_DAY, 0);
  if (day === todayKeyValue) {
    return relativeDayWord(0, language, true);
  }
  if (day === yesterdayKey) {
    return relativeDayWord(-1, language, true);
  }
  if (day === tomorrowKey) {
    return relativeDayWord(1, language, true);
  }
  return personDayHeading(day, language, todayKeyValue.slice(0, 4));
}

/**
 * Today's date key ("YYYY-MM-DD") in the viewer's day cut. A day strictly after this
 * is "future". `offset` is minutes east of UTC, the same value Home uses.
 */
export function todayKey(nowMs: number = Date.now(), offset: ViewerTimeZone = 0): string {
  return calendarDayAt(nowMs, offset);
}

/** The day an entry sits under: the viewer's day cut, or "" when it has no usable time. */
export function entryDay(entry: ExplorerFeedEntry, offset: ViewerTimeZone = 0): string {
  const value = recordTimeValue(entry);
  return typeof value === "string" ? recordCalendarDay(value, offset) : "";
}

/** True when a feed entry's day is strictly AFTER today (a scheduled/future record). */
export function isFutureDay(day: string, nowMs: number = Date.now(), offset: ViewerTimeZone = 0): boolean {
  return day !== "" && day > todayKey(nowMs, offset);
}

// ─── Burst collapse ──────────────────────────────────────────────────────────
//
// When a single (connectionId, stream) pair contributes >= BURST_THRESHOLD
// records in a day group, collapse them into one expandable "burst" row so
// the feed stays legible ("84,000 WhatsApp messages" instead of 84,000 rows).

/** Collapse partitions with >= this many records per day into burst groups. */
export const BURST_THRESHOLD = 10;

/**
 * How many content rows a burst shows BY DEFAULT (the `preview` state).
 *
 * SLVP rule (review-gated 2026-06-22, prior art Linear/Slack/Datadog): a
 * browse feed must never render a same-stream cluster as a ZERO-row count header.
 * A burst therefore always shows its first `PREVIEW_COUNT` records inline; the
 * remainder is reachable via an explicit "Show all M" action. This preserves
 * count==reachability AND content-visibility, and never dumps an N-row wall.
 */
export const PREVIEW_COUNT = 4;

export interface BurstGroup {
  /** All entries in this burst (not paginated further client-side). */
  entries: ExplorerFeedEntry[];
  /**
   * Whether the burst is fully expanded (all `entries` shown). Default `false` =
   * the `preview` state: only `preview` rows render, with a "Show all M" action.
   */
  expanded: boolean;
  /** Unique key for this burst: "<connectionId|connectorId>::<stream>". */
  key: string;
  /**
   * The first `PREVIEW_COUNT` entries — shown inline even when collapsed, so a
   * burst is NEVER a content-less header. (Always === entries.slice(0, PREVIEW_COUNT).)
   */
  preview: ExplorerFeedEntry[];
}

/**
 * One render unit inside a day group: either a standalone `single` entry or a
 * collapsed `burst`. Each carries its representative `latestAt` — the NEWEST time
 * the unit covers. For a burst, this is the first member after ordering the
 * day's records. An undated unit has a null `latestAt`.
 *
 * Prior art (docs/research/explore-burst-ordering-prior-art-2026-06-22.md):
 * Stream/Gmail/GitHub/Slack consensus — a group inherits its newest member's
 * timestamp and the day's render units (bursts AND singles) sort newest-first by
 * that. Rendering bursts-before-singles in first-seen order is the documented
 * GitHub-class anti-pattern that produced the live 23m→19m→31m scatter.
 */
export type DayRenderUnit =
  | { kind: "single"; entry: ExplorerFeedEntry; latestAt: string | null }
  | { kind: "burst"; burst: BurstGroup; latestAt: string | null };

export interface DayGroupWithBursts {
  /** Partitions at or above the burst threshold, rendered as groups. */
  bursts: BurstGroup[];
  /** Calendar date string "YYYY-MM-DD", or "" for undated entries. */
  day: string;
  /** Human-readable label produced by `dayLabel`. */
  label: string;
  /** Entries below the burst threshold, rendered individually. */
  singles: ExplorerFeedEntry[];
  /**
   * The day's render units (singles + bursts) interleaved in DISPLAY order. This
   * is the SINGLE source of truth the canvas renders, so the view can never
   * re-introduce the bursts-before-singles misorder. `singles`/`bursts` are kept
   * for back-compat (counts, tests) but are NOT the render order.
   */
  units: DayRenderUnit[];
}

type OrderedEntry = ReturnType<typeof orderRecordsByDay<ExplorerFeedEntry>>[number];

const partitionKey = ({ entry, dateOnly }: OrderedEntry): string =>
  `${entry.connectionId ?? entry.connectorId}::${entry.stream}${dateOnly ? "::date-only" : ""}`;

/** Split one ordered day into singles and bursts. Date-only entries stay after all timed units. */
function splitDayBursts(entries: OrderedEntry[]): Pick<DayGroupWithBursts, "bursts" | "singles" | "units"> {
  const partitionCounts = new Map<string, number>();
  for (const record of entries) {
    const key = partitionKey(record);
    partitionCounts.set(key, (partitionCounts.get(key) ?? 0) + 1);
  }

  const singles: ExplorerFeedEntry[] = [];
  const burstByKey = new Map<string, BurstGroup>();
  const units: DayRenderUnit[] = [];
  for (const record of entries) {
    const { entry, day } = record;
    const latestAt = day ? recordTimeValue(entry) : null;
    const key = partitionKey(record);
    if ((partitionCounts.get(key) ?? 0) < BURST_THRESHOLD) {
      singles.push(entry);
      units.push({ entry, kind: "single", latestAt });
      continue;
    }
    const existing = burstByKey.get(key);
    if (existing) {
      existing.entries.push(entry);
    } else {
      const burst: BurstGroup = { entries: [entry], expanded: false, key, preview: [] };
      burstByKey.set(key, burst);
      units.push({ burst, kind: "burst", latestAt });
    }
  }
  const bursts = [...burstByKey.values()];
  for (const burst of bursts) {
    burst.preview = burst.entries.slice(0, PREVIEW_COUNT);
  }
  return { bursts, singles, units };
}

function groupDays(
  feed: readonly ExplorerFeedEntry[], nowMs: number, zone: ViewerTimeZone, language: string,
  bursts: boolean, direction: "newest" | "soonest" = "newest",
): DayGroupWithBursts[] {
  const dayMap = new Map<string, OrderedEntry[]>();
  for (const record of orderRecordsByDay(feed, zone, direction)) {
    const bucket = dayMap.get(record.day) ?? [];
    bucket.push(record);
    dayMap.set(record.day, bucket);
  }
  return Array.from(dayMap, ([day, records]) => {
    const label = dayLabel(day, nowMs, zone, language);
    if (bursts) return { day, label, ...splitDayBursts(records) };
    const units: DayRenderUnit[] = records.map(({ entry }) => ({
      entry, kind: "single", latestAt: day ? recordTimeValue(entry) : null,
    }));
    return { bursts: [], day, label, singles: records.map(({ entry }) => entry), units };
  });
}

export function groupFeedWithBursts(
  feed: readonly ExplorerFeedEntry[], nowMs: number, zone: ViewerTimeZone, language: string,
): DayGroupWithBursts[] {
  return groupDays(feed, nowMs, zone, language, true);
}

/** Upcoming uses soonest-first days and flat rows to avoid nesting disclosures. */
export function groupFeedDaysNoBursts(
  feed: readonly ExplorerFeedEntry[], nowMs: number, zone: ViewerTimeZone, language: string,
  direction: "newest" | "soonest" = "newest",
): DayGroupWithBursts[] {
  return groupDays(feed, nowMs, zone, language, false, direction);
}

export interface PartitionedFeed {
  /** Today-and-earlier records, the normal newest-first day grouping. */
  past: DayGroupWithBursts[];
  /**
   * Future-dated records (day strictly after today), FORWARD-chronological
   * (soonest future first) and day-bucketed. Rendered as a collapsed-by-default
   * "Upcoming" section at the top of the feed so scheduled items (e.g. YNAB future
   * budget months) never sit above today's actual activity. Prior art:
   * docs/research/explore-future-dated-records-prior-art-2026-06-21.md.
   */
  upcoming: DayGroupWithBursts[];
  /** Total future records across all upcoming groups (for the collapsed count). */
  upcomingCount: number;
}

/**
 * Partition an already-sorted (descending) feed into an Upcoming (future) section
 * and the normal past/today feed. The main timeline is clamped to today/now; future
 * rows move into a forward-chronological Upcoming bucket. Undated entries ("" day)
 * stay in `past` (they are not "future").
 */
export function partitionFeedByTime(feed: readonly ExplorerFeedEntry[], nowMs: number, offset: ViewerTimeZone, language: string): PartitionedFeed {
  const cutoff = todayKey(nowMs, offset);
  const futureEntries: ExplorerFeedEntry[] = [];
  const pastEntries: ExplorerFeedEntry[] = [];
  for (const entry of feed) {
    const day = entryDay(entry, offset);
    if (day !== "" && day > cutoff) {
      futureEntries.push(entry);
    } else {
      pastEntries.push(entry);
    }
  }

  const upcoming = groupFeedDaysNoBursts(futureEntries, nowMs, offset, language, "soonest");
  const past = groupFeedWithBursts(pastEntries, nowMs, offset, language);
  return { past, upcoming, upcomingCount: futureEntries.length };
}

/** What a day draws, in order: a burst, or a row (a record, or a run of records that would all read the same date fallback). */
export type DayItem =
  | { burst: BurstGroup; kind: "burst" }
  | { item: FeedRowItem<ExplorerFeedEntry>; kind: "row" };

/** The day's units with every stretch of consecutive single records grouped by `groupDateFallbackRuns`. */
export function dayItems(
  units: readonly DayRenderUnit[],
  allowFallbackGrouping = true,
  { kindOf, language }: { kindOf?: KindLabeler; language?: string } = {},
): DayItem[] {
  const items: DayItem[] = [];
  let singles: ExplorerFeedEntry[] = [];
  const flush = () => {
    // With a kind chosen, every record keeps its own row: grouping them would hide the list behind one click.
    const rows = allowFallbackGrouping ? groupDateFallbackRuns(singles, undefined, language, undefined, kindOf) : singles.map((entry) => ({ entry }));
    items.push(...rows.map((item): DayItem => ({ item, kind: "row" })));
    singles = [];
  };
  for (const unit of units) {
    if (unit.kind === "single") {
      singles.push(unit.entry);
    } else {
      flush();
      items.push({ burst: unit.burst, kind: "burst" });
    }
  }
  flush();
  return items;
}
