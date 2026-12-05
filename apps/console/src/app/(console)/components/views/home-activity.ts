// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Home's subtitle: the newest thing an app did, else the newest records, else the counts. Each line is
 * built only from facts Home already reads (app reads, the page of newest records, the source list),
 * so it can state nothing the page below does not show.
 */

import { appSourceName, formatAppLastRead, type AppAccess as ProjectedApp } from "../../apps/app-access.ts";
import { personDay, personOffsetAt, type PersonClock } from "../../history/day-cut.ts";
import { homeAppReadLine, homeRecordsTodayLine } from "./home-copy.ts";

export interface NewestAppRead {
  app: string;
  /** The data sources whose newest read is that instant; empty when the read named none. */
  sources: string[];
  at: string;
}

function at(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function sourceReadName(row: ProjectedApp["sourceAccess"][number]): string {
  return row.all_accounts ? appSourceName(row.source, row.connector_display_name) ?? "Data source" : row.name || "Data source";
}

/** The app read that happened last, among the apps that can read now (the ones the Apps section lists). */
export function newestAppRead(apps: readonly ProjectedApp[]): NewestAppRead | null {
  let newest: ProjectedApp | null = null;
  for (const app of apps) {
    if (app.state === "reading" && at(app.lastRead) > at(newest?.lastRead)) newest = app;
  }
  if (newest === null || newest.lastRead === null) return null;
  const readAt = at(newest.lastRead);
  const sources = newest.sourceAccess.filter((row) => row.in_force && at(row.last_read_at) === readAt);
  return { app: newest.name, at: newest.lastRead, sources: [...new Set(sources.map(sourceReadName))] };
}

/** Today in the person's own day; with no clock reported yet, the last 24 hours, which is all that can be said. */
function readToday(readAt: string, now: number, offset: number | null, clock: PersonClock | null): boolean {
  if (offset === null) return now - at(readAt) < 86_400_000;
  const readOffset = clock ? personOffsetAt(readAt, clock) : offset;
  return personDay(readAt, readOffset) === personDay(now, offset);
}

export function homeActivityLine(input: {
  /** Null when the apps could not be read: no sentence about them. */
  apps: readonly ProjectedApp[] | null;
  /** Null when the records could not be read, or the person's day is not known. */
  records: { records: number; sources: number; partial: boolean } | null;
  /** What Home says when neither happened today: the counts. */
  counts: string | null;
  now: number;
  offset: number | null;
  clock: PersonClock | null;
}): string | null {
  const read = input.apps === null ? null : newestAppRead(input.apps);
  if (read !== null && readToday(read.at, input.now, input.offset, input.clock)) {
    return homeAppReadLine(read.app, read.sources, formatAppLastRead(read.at, input.now));
  }
  if (input.records !== null && input.records.records > 0) {
    return homeRecordsTodayLine(input.records.records, input.records.sources, input.records.partial);
  }
  return input.counts;
}
