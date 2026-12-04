// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatRelative } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { Fragment, type ReactNode } from "react";
import { exploreRecordCalendarDate, isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { dayLabel, personDay } from "../../history/day-cut.ts";
import { entryDay } from "../../explore/explore-feed-grouping.ts";
import { recordClockLabel, recordTimeValue, writtenRecordDay } from "../../explore/record-calendar-day.ts";
import { kindSentenceKey } from "../../lib/kind-sentence.ts";
import { RecordRow } from "../record-row.tsx";
import { EmptyRows, RowGroup } from "../row.tsx";
import { readSourceName, type HistorySource } from "../../history/source-names.ts";
import { HOME_RECORD_ROW_LIMIT, homeMoreRecords } from "./home-copy.ts";

export const HOME_RECORD_SAMPLE = 32;
const SOURCE_DAY_ROW_LIMIT = 2;

function sourceDayKey(entry: ExplorerFeedEntry, day: string | null): string {
  return JSON.stringify([entry.connectionId ?? entry.connectorId, day]);
}

type HiddenKinds = readonly { connectionId: string; stream: string }[];

/** The records Home may lead with: feed rows with a time, minus the kinds the person hid from Today. One rule for the rows and for the subtitle's count. */
function eligibleHomeEntries(entries: ExplorerFeedEntry[], hiddenKinds: HiddenKinds): ExplorerFeedEntry[] {
  const hidden = new Set(hiddenKinds.map(choice => JSON.stringify([choice.connectionId, choice.stream])))
  return entries.filter(entry => isMixedFeedRow(entry) && Number.isFinite(Date.parse(recordTimeValue(entry))) && !hidden.has(JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream])))
}

/**
 * How many of the newest records are dated today, and from how many data sources. The read is one page,
 * newest first: the count is exact once a record older than today shows the page reached past today, or
 * the page was not cut short; otherwise it is a floor (`partial`). Null when the person's day is not known.
 */
export function homeTodayRecords(entries: ExplorerFeedEntry[], { offset, timeZone, hiddenKinds = [], hasMore, now }: { offset: number | null; timeZone?: string; hiddenKinds?: HiddenKinds; hasMore: boolean; now: number }): { records: number; sources: number; partial: boolean } | null {
  if (offset === null) return null;
  const eligible = eligibleHomeEntries(entries, hiddenKinds);
  const today = personDay(now, offset);
  const days = eligible.map(entry => entryDay(entry, timeZone ?? offset));
  const todays = eligible.filter((_, index) => days[index] === today);
  return {
    partial: (hasMore || eligible.length > HOME_RECORD_SAMPLE) && !days.some(day => day !== "" && day < today),
    records: todays.length,
    sources: new Set(todays.map(entry => entry.connectionId ?? entry.connectorId)).size,
  };
}

export function homeRecordRows(entries: ExplorerFeedEntry[], offset: number | null, hiddenKinds: HiddenKinds = [], timeZone?: string) {
  const eligible = eligibleHomeEntries(entries, hiddenKinds)
  const sample = eligible.slice(0, HOME_RECORD_SAMPLE)
    .sort((left, right) => Date.parse(recordTimeValue(right)) - Date.parse(recordTimeValue(left)));
  const groups = new Map<string, { total: number; shown: number; lastShown: ExplorerFeedEntry | null }>();
  const visible: { day: string | null; entry: ExplorerFeedEntry; key: string }[] = [];

  for (const entry of sample) {
    const day = offset === null ? null : entryDay(entry, timeZone ?? offset);
    const key = sourceDayKey(entry, day);
    let group = groups.get(key);
    if (!group) {
      group = { total: 0, shown: 0, lastShown: null };
      groups.set(key, group);
    }
    group.total += 1;
    if (visible.length < HOME_RECORD_ROW_LIMIT && group.shown < SOURCE_DAY_ROW_LIMIT) {
      group.shown += 1;
      group.lastShown = entry;
      visible.push({ day, entry, key });
    }
  }

  // The response is ordered by record time. A page-level has_more flag cannot
  // say which source or day is missing a record. One extra eligible row can.
  const next = eligible[HOME_RECORD_SAMPLE];
  const incompleteKey = next && isMixedFeedRow(next) && Number.isFinite(Date.parse(recordTimeValue(next)))
    ? sourceDayKey(next, offset === null ? null : entryDay(next, timeZone ?? offset)) : null;

  return visible.map(({ day, entry, key }) => {
    const group = groups.get(key);
    const lastForSourceDay = group?.lastShown === entry;
    const unshown = lastForSourceDay ? group.total - group.shown : 0;
    const knownExtra = lastForSourceDay && key === incompleteKey;
    return { day, entry, more: unshown || Number(knownExtra), partial: unshown > 0 && knownExtra };
  });
}

function moreFromName(sources: HistorySource[], entry: ExplorerFeedEntry): string {
  const known = entry.connectionId !== undefined && sources.some((source) => source.id === entry.connectionId);
  return known ? readSourceName(sources, entry.connectionId ?? null, entry.connectorId) : entry.connectionDisplayName ?? "this data source";
}

function homeRecordTimeLabel(value: string, offset: number | null, timeZone: string | undefined, now: number): string | null {
  if (offset !== null) return recordClockLabel(value, { offset, timeZone });
  if (writtenRecordDay(value)) return exploreRecordCalendarDate(value);
  return Number.isFinite(Date.parse(value)) ? formatRelative(new Date(value), now) : null;
}

export function NewRecords({ entries, failed, hiddenKinds = [], now, kindSentences, sources = [], timezoneOffset, timeZone }: {
  entries: ExplorerFeedEntry[];
  failed: boolean;
  hiddenKinds?: readonly { connectionId: string; stream: string }[];
  now: number;
  /** The sentence for each kind (by connector and stream) that has a declared name; a record with a bare kind title shows it. */
  kindSentences?: ReadonlyMap<string, string> | undefined;
  /** The data sources, so a line can name a service and add the account only when there are several. */
  sources?: HistorySource[];
  timezoneOffset: number | null;
  timeZone?: string;
}) {
  const offset = timezoneOffset === null ? null : -timezoneOffset;
  const rows = homeRecordRows(entries, offset, hiddenKinds, timeZone);
  let content: ReactNode;
  if (failed) {
    content = <EmptyRows note="Couldn’t load new records." add={{ label: "Try again", href: "/" }} />;
  } else if (rows.length === 0) {
    // Records that exist but cannot lead Home are not "coming"; Explore still reaches them.
    content = <EmptyRows note={entries.length > 0 ? "Nothing new to show today." : "Your newest records will appear here."} />;
  } else {
    content = rows.map(({ day, entry, more, partial }, index) => (
      <Fragment key={JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId])}>
        {offset === null || day === null || day === rows[index - 1]?.day ? null : (
          <p className="rr-g-record-day">{dayLabel(day, offset, now)}</p>
        )}
        <RecordRow entry={entry} now={now} timeLabel={homeRecordTimeLabel(recordTimeValue(entry), offset, timeZone, now)} detail={entry.preview?.author} kindSentence={kindSentences?.get(kindSentenceKey(entry.connectorId, entry.stream))} />
        {more ? (
          <a className="rr-g-row__more hover:underline" href={entry.connectionId ? `/explore?connection=${encodeURIComponent(entry.connectionId)}` : "/explore"}>
            <span className="rr-g-second">{homeMoreRecords(more, moreFromName(sources, entry), partial)}</span>
          </a>
        ) : null}
      </Fragment>
    ));
  }
  return (
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      {content}
    </RowGroup>
  );
}
