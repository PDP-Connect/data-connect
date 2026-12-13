// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatReadRelativeTime } from "@pdpp/display/relative-time";
import { formatReadDate, formatReadDateTime, readStoredTime, storedTimeSortKey } from "@pdpp/display/date-words";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { Fragment, type ReactNode } from "react";
import { groupDateFallbackRuns, isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { dayLabel, personDay } from "../../history/day-cut.ts";
import { entryDay } from "../../explore/explore-feed-grouping.ts";
import { recordTimeValue } from "../../explore/record-calendar-day.ts";
import { RecordRow, RecordRunRow } from "../record-row.tsx";
import { EmptyRows, RowGroup } from "../row.tsx";
import { NO_NAME_FALLBACK } from "../../lib/connection-display-name.ts";
import { recordCopyTimestamp } from "../../lib/record-timestamps.ts";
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
  return entries.filter(entry => isMixedFeedRow(entry) && storedTimeSortKey(recordTimeValue(entry)) !== null && !hidden.has(JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream])))
}

/**
 * How many of today's records the rows on Home account for (each row's own records plus its "and N more"), and
 * from how many data sources. A count printed over rows is the count of those rows. It is exact only when the read
 * returned every record (`hasMore` false) and no row was cut by Home's row limit; otherwise it is a floor
 * (`partial`), because the page is not known to be ordered by the timestamp counted here, so an older row on it
 * does not prove today's records ended. Null when the person's day is not known.
 */
export function homeTodayRecords(entries: ExplorerFeedEntry[], { offset, timeZone, hiddenKinds = [], hasMore, now }: { offset: number | null; timeZone?: string; hiddenKinds?: HiddenKinds; hasMore: boolean; now: number }): { records: number; sources: number; partial: boolean } | null {
  if (offset === null) return null;
  const today = personDay(now, offset);
  const eligibleToday = eligibleHomeEntries(entries, hiddenKinds).filter(entry => entryDay(entry, timeZone ?? offset) === today).length;
  const rows = homeRecordRows(entries, offset, hiddenKinds, timeZone).filter(row => row.day === today);
  const records = rows.reduce((sum, row) => sum + ("run" in row && row.run ? row.run.run.length : 1) + row.more, 0);
  return {
    partial: hasMore || records < eligibleToday || rows.some(row => row.partial),
    records,
    sources: new Set(rows.map(row => row.entry.connectionId ?? row.entry.connectorId)).size,
  };
}

export function homeRecordRows(entries: ExplorerFeedEntry[], offset: number | null, hiddenKinds: HiddenKinds = [], timeZone?: string) {
  const eligible = eligibleHomeEntries(entries, hiddenKinds)
  const sample = eligible.slice(0, HOME_RECORD_SAMPLE)
    .sort((left, right) => (storedTimeSortKey(recordTimeValue(right)) ?? 0) - (storedTimeSortKey(recordTimeValue(left)) ?? 0));
  const groups = new Map<string, { total: number; shownRecords: number; shownRows: number; lastShown: ExplorerFeedEntry | null }>();
  const visible: { day: string | null; entry: ExplorerFeedEntry; key: string; run?: { label: string; run: readonly ExplorerFeedEntry[] } }[] = [];

  const dayOf = (entry: ExplorerFeedEntry) => (offset === null ? null : entryDay(entry, timeZone ?? offset));
  // A stretch of records that would all read "<Kind> from <date>" is one row, so a list never repeats it.
  // It never crosses a local day: each day is grouped on its own. Counts below are records, not rows.
  for (const item of groupDateFallbackRuns(sample, (entry) => dayOf(entry) ?? "", undefined, carriedSourceName)) {
    const entry = "run" in item ? item.run[0] as ExplorerFeedEntry : item.entry;
    const day = dayOf(entry);
    const key = sourceDayKey(entry, day);
    let group = groups.get(key);
    if (!group) {
      group = { total: 0, shownRecords: 0, shownRows: 0, lastShown: null };
      groups.set(key, group);
    }
    const records = "run" in item ? item.run.length : 1;
    group.total += records;
    if (visible.length < HOME_RECORD_ROW_LIMIT && group.shownRows < SOURCE_DAY_ROW_LIMIT) {
      group.shownRows += 1;
      group.shownRecords += records;
      group.lastShown = entry;
      visible.push({ day, entry, key, ...("run" in item ? { run: item } : {}) });
    }
  }

  // The response is ordered by record time. A page-level has_more flag cannot
  // say which source or day is missing a record. One extra eligible row can.
  const next = eligible[HOME_RECORD_SAMPLE];
  const incompleteKey = next
    ? sourceDayKey(next, offset === null ? null : entryDay(next, timeZone ?? offset)) : null;

  return visible.map(({ day, entry, key, run }) => {
    const group = groups.get(key);
    const lastForSourceDay = group?.lastShown === entry;
    const unshown = lastForSourceDay ? group.total - group.shownRecords : 0;
    const knownExtra = lastForSourceDay && key === incompleteKey;
    return { day, entry, more: unshown || Number(knownExtra), partial: unshown > 0 && knownExtra, ...(run ? { run } : {}) };
  });
}

/** A source name the read really carries: the "this data source" stand-in is not a name. */
function carriedSourceName(entry: ExplorerFeedEntry): string | null {
  const name = entry.sourceName ?? entry.connectionDisplayName;
  return name && name !== NO_NAME_FALLBACK ? name : null;
}

/** The source and its account, once: an account label that already carries the joined name is not joined again. */
function joinedAccountName(entry: ExplorerFeedEntry): string {
  const account = entry.accountLabel?.trim();
  if (!account) return entry.sourceName ?? "";
  return entry.sourceName && account !== entry.sourceName && !account.startsWith(`${entry.sourceName} · `)
    ? `${entry.sourceName} · ${account}` : account;
}

/** Who "and N more from …" names: the source's plain name, with the account beside it only when the person has two of that source. Null when no name is known; the line then says only "and N more". */
function moreFromName(sources: HistorySource[], entry: ExplorerFeedEntry, twice: boolean): string | null {
  if (entry.sourceName) return twice ? joinedAccountName(entry) : entry.sourceName;
  const known = sources.find((source) => source.id === entry.connectionId);
  if (!known) return carriedSourceName(entry);
  // readSourceName is the shared account label ("Gmail · account"); a sole account is named plainly.
  return twice ? readSourceName(sources, entry.connectionId ?? null, entry.connectorId) : known.serviceName ?? readSourceName(sources, entry.connectionId ?? null, entry.connectorId);
}

function homeUngroupedRecordTimeLabel(value: string, now: number, language: string): string | null {
  const time = readStoredTime(value);
  switch (time.kind) {
    case "calendar-day": return formatReadDate(time, "UTC", language, now);
    case "wall-time": return formatReadDateTime(time, "UTC", language, now);
    case "instant": return formatReadRelativeTime(time, { now, language, zone: "UTC" });
    case "unreadable": return null;
  }
}

export function NewRecords({ entries, failed, hiddenKinds = [], language, now, sources = [], timezoneOffset, timeZone }: {
  entries: ExplorerFeedEntry[];
  failed: boolean;
  hiddenKinds?: readonly { connectionId: string; stream: string }[];
  /** The person's language, for the day headings and any written date. */
  language: string;
  now: number;
  /** The data sources, so a line can name a service and add the account only when there are several. */
  sources?: HistorySource[];
  timezoneOffset: number | null;
  timeZone?: string;
}) {
  const offset = timezoneOffset === null ? null : -timezoneOffset;
  const rows = homeRecordRows(entries, offset, hiddenKinds, timeZone);
  // The account is named beside the source only for a source the person has twice.
  const twice = new Set(sources.filter((source, index) => sources.findIndex(other => other.connector === source.connector) !== index).map(source => source.connector));
  const accountFor = (entry: ExplorerFeedEntry) => twice.has(entry.connectorId) ? joinedAccountName(entry) || undefined : carriedSourceName(entry);
  let content: ReactNode;
  if (failed) {
    content = <EmptyRows note="Couldn’t load new records." add={{ label: "Try again", href: "/" }} />;
  } else if (rows.length === 0) {
    // Records that exist but cannot lead Home are not "coming"; Explore still reaches them.
    content = <EmptyRows note={entries.length > 0 ? "Nothing new to show today." : "Your newest records will appear here."} />;
  } else {
    content = rows.map(({ day, entry, more, partial, run }, index) => (
      <Fragment key={JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId])}>
        {offset === null || day === null || day === rows[index - 1]?.day ? null : (
          <p className="rr-g-record-day">{dayLabel(day, timeZone ?? offset, language, now)}</p>
        )}
        {run ? (
          <RecordRunRow underDayHeading={day !== null} language={language} at={recordTimeValue(entry)} copyAt={recordCopyTimestamp(entry)} connectorId={entry.connectorId} label={run.label} now={now} zone={timeZone ?? offset ?? 0} source={carriedSourceName(entry) ?? "Data source"}>
            {run.run.map(member => <RecordRow key={member.recordId} language={language} entry={member} now={now} zone={timeZone ?? offset ?? 0} underDayHeading={day !== null} timeLabel={day === null ? homeUngroupedRecordTimeLabel(recordTimeValue(member), now, language) : undefined} detail={member.preview?.author} account={accountFor(member)} />)}
          </RecordRunRow>
        ) : (
          <RecordRow entry={entry} language={language} now={now} zone={timeZone ?? offset ?? 0} underDayHeading={day !== null} timeLabel={day === null ? homeUngroupedRecordTimeLabel(recordTimeValue(entry), now, language) : undefined} detail={entry.preview?.author} account={accountFor(entry)} />
        )}
        {more ? (
          <a className="rr-g-row__more hover:underline" href={entry.connectionId ? `/explore?connection=${encodeURIComponent(entry.connectionId)}` : "/explore"}>
            <span className="rr-g-second">{homeMoreRecords(more, moreFromName(sources, entry, twice.has(entry.connectorId)), partial, language)}</span>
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
