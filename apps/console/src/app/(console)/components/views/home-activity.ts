// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Home's subtitle: the newest thing an app did, else the newest records, else the counts. Each line is
 * built only from facts Home already reads (app reads, the page of newest records, the source list),
 * so it can state nothing the page below does not show.
 */

import { appSourceName, formatAppLastRead, type AppAccess as ProjectedApp } from "../../apps/app-access.ts";
import { personDay, personOffsetAt, type PersonClock } from "../../history/day-cut.ts";
import type { PersonDateSettings } from "../../history/person-date-context.tsx";
import { newestRead, readInstant } from "../../lib/newest-read.ts";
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

/**
 * The app read that happened last, among the apps that can read now (the ones the Apps section lists). A read dated
 * after `now` is not a read that happened (lib/newest-read.ts, the rule the Apps list shares): it is skipped before the
 * newest is chosen, so one such read (a clock that ran ahead) cannot hide the reads that did.
 */
export function newestAppRead(apps: readonly ProjectedApp[], now: number): NewestAppRead | null {
  const rows = apps.flatMap((app) => (app.state === "reading" ? app.sourceAccess.filter((row) => row.in_force).map((row) => ({ app, row })) : []));
  const newest = newestRead(rows, ({ row }) => row.last_read_at, now);
  if (newest === null) return null;
  const { app } = newest.item;
  const sources = app.sourceAccess.filter((row) => row.in_force && at(row.last_read_at) === newest.ms);
  return { app: app.name, at: newest.at, sources: [...new Set(sources.map(sourceReadName))] };
}

/** Today in the person's own day; with no clock reported yet, the last 24 hours, which is all that can be said. A read after `now` is never today. */
function readToday(readAt: string, now: number, offset: number | null, clock: PersonClock | null): boolean {
  const readMs = readInstant(readAt, now);
  if (readMs === null) return false;
  if (offset === null) return now - readMs < 86_400_000;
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
  /** The language and zone Home writes its dates in: the last read is said in the person's own day. */
  person: PersonDateSettings;
}): string | null {
  const read = input.apps === null ? null : newestAppRead(input.apps, input.now);
  if (read !== null && readToday(read.at, input.now, input.offset, input.clock)) {
    return homeAppReadLine(read.app, read.sources, formatAppLastRead(read.at, input.now, input.person), input.person.language);
  }
  if (input.records !== null && input.records.records > 0) {
    return homeRecordsTodayLine(input.records.records, input.records.sources, input.records.partial, input.person.language);
  }
  return input.counts;
}
