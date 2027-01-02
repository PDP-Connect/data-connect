// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { Fragment, type ReactNode } from "react";
import { SourceName } from "../../../../components/source-name.tsx";
import { groupDateFallbackRuns, isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { dayLabel, personDay } from "../../history/day-cut.ts";
import { orderRecordsByDay, recordTimeValue, type ViewerTimeZone } from "../../explore/record-calendar-day.ts";
import { RecordRow, RecordRunRow, recordRunMemberIds } from "../record-row.tsx";
import { RecordRunOpenScope } from "../record-run-disclosure.tsx";
import { EmptyRows, RowGroup } from "../row.tsx";
import { NO_NAME_FALLBACK } from "../../lib/connection-display-name.ts";
import { sourceName, type HistorySource } from "../../history/source-names.ts";
import { HOME_RECORD_ROW_LIMIT, homeMoreRecords } from "./home-copy.ts";

export const HOME_RECORD_SAMPLE = 32;
const SOURCE_DAY_ROW_LIMIT = 2;

function sourceDayKey(entry: ExplorerFeedEntry, day: string | null): string {
  return JSON.stringify([entry.connectionId ?? entry.connectorId, day]);
}

type HiddenKinds = readonly { connectionId: string; stream: string }[];

/** The records Home may lead with: feed rows with a time, minus the kinds the person hid from Home. One rule for the rows and for the subtitle's count. */
function eligibleHomeEntries(entries: ExplorerFeedEntry[], hiddenKinds: HiddenKinds, zone: ViewerTimeZone) {
  const hidden = new Set(hiddenKinds.map(choice => JSON.stringify([choice.connectionId, choice.stream])));
  const visible = entries.filter(entry => isMixedFeedRow(entry) && !hidden.has(JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream])));
  return orderRecordsByDay(visible, zone).filter(({ day }) => day !== "");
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
  const zone = timeZone ?? offset;
  const today = personDay(now, zone);
  const eligible = eligibleHomeEntries(entries, hiddenKinds, zone);
  const eligibleToday = eligible.filter(({ day }) => day === today).length;
  const rows = sampleHomeRecords(eligible, true).filter(row => row.day === today);
  const records = rows.reduce((sum, row) => sum + ("run" in row && row.run ? row.run.run.length : 1) + row.more, 0);
  return {
    partial: hasMore || records < eligibleToday || rows.some(row => row.partial),
    records,
    sources: new Set(rows.map(row => row.entry.connectionId ?? row.entry.connectorId)).size,
  };
}

export function homeRecordRows(entries: ExplorerFeedEntry[], offset: number | null, hiddenKinds: HiddenKinds = [], timeZone?: string) {
  return sampleHomeRecords(eligibleHomeEntries(entries, hiddenKinds, timeZone ?? offset ?? 0), offset !== null);
}

function sampleHomeRecords(eligible: ReturnType<typeof eligibleHomeEntries>, showDays: boolean) {
  const sample = eligible.slice(0, HOME_RECORD_SAMPLE);
  const days = new Map(sample.map(({ entry, day }) => [entry, day]));
  const groups = new Map<string, { total: number; shownRecords: number; shownRows: number; lastShown: ExplorerFeedEntry | null }>();
  const visible: { day: string | null; entry: ExplorerFeedEntry; key: string; run?: { label: string; run: readonly ExplorerFeedEntry[] } }[] = [];

  const dayOf = (entry: ExplorerFeedEntry) => showDays ? days.get(entry) ?? null : null;
  // A stretch of records that would all read "<Kind> from <date>" is one row, so a list never repeats it.
  // It never crosses a local day: each day is grouped on its own. Counts below are records, not rows.
  for (const item of groupDateFallbackRuns(sample.map(({ entry }) => entry), (entry) => dayOf(entry) ?? "", undefined, carriedSourceName)) {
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

  // A page-level has_more flag cannot say which source or day is missing a record.
  // One extra eligible row from the same ordering can.
  const next = eligible[HOME_RECORD_SAMPLE];
  const incompleteKey = next
    ? sourceDayKey(next.entry, showDays ? next.day : null) : null;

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
  const name = entry.connectionDisplayName ?? entry.sourceName;
  return name && name !== NO_NAME_FALLBACK ? name : null;
}

/** Prefer the same source name as the rest of Home, if the inventory carries this connection. */
function homeRecordSourceName(sources: HistorySource[], entry: ExplorerFeedEntry): string | null {
  if (sources.some(source => source.id === entry.connectionId)) {
    return sourceName(sources, entry.connectionId ?? null, entry.connectorId);
  }
  return carriedSourceName(entry);
}

export function NewRecords({ entries, failed, hiddenKinds = [], language, now, sources = [], timezoneOffset, timeZone }: {
  entries: ExplorerFeedEntry[];
  failed: boolean;
  hiddenKinds?: readonly { connectionId: string; stream: string }[];
  /** The person's language, for the day headings and any written date. */
  language: string;
  now: number;
  /** Data sources carry the same display names as the rest of Home. */
  sources?: HistorySource[];
  timezoneOffset: number | null;
  timeZone?: string;
}) {
  const offset = timezoneOffset === null ? null : -timezoneOffset;
  const rows = homeRecordRows(entries, offset, hiddenKinds, timeZone);
  const accountFor = (entry: ExplorerFeedEntry) => homeRecordSourceName(sources, entry);
  let content: ReactNode;
  if (failed) {
    content = <EmptyRows note="Couldn’t load new records." add={{ label: "Try again", href: "/" }} />;
  } else if (rows.length === 0) {
    const kinds = new Set(entries.map(entry => entry.stream));
    const connections = new Set(entries.map(entry => entry.connectionId));
    const params = new URLSearchParams();
    for (const kind of kinds) params.append("stream", kind);
    if (entries.every(entry => Boolean(entry.connectionId))) for (const id of connections) if (id) params.append("connection", id);
    const href = `/explore?${params}`;
    content = <EmptyRows note={entries.length > 0 ? <>New records came in that aren’t shown here. <a href={href}>See them</a>.</> : "Your newest records will appear here."} />;
  } else {
    content = rows.map(({ day, entry, more, partial, run }, index) => {
      const moreWords = homeMoreRecords(more, accountFor(entry), partial, language);
      return (
        <Fragment key={JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId])}>
          {offset === null || day === null || day === rows[index - 1]?.day ? null : (
            <p className="rr-g-record-day">{dayLabel(day, timeZone ?? offset, language, now)}</p>
          )}
          {run ? (
            <RecordRunRow memberIds={recordRunMemberIds(run.run)} language={language} at={recordTimeValue(entry)} connectorId={entry.connectorId} label={run.label} now={now} zone={timeZone ?? offset ?? 0} underDayHeading={offset !== null} source={accountFor(entry) ?? "Data source"}>
              {run.run.map(member => <RecordRow key={member.recordId} language={language} entry={member} now={now} zone={timeZone ?? offset ?? 0} underDayHeading={offset !== null} account={accountFor(member)} />)}
            </RecordRunRow>
          ) : (
            <RecordRow entry={entry} language={language} now={now} zone={timeZone ?? offset ?? 0} underDayHeading={offset !== null} account={accountFor(entry)} />
          )}
          {more ? (
            <a className="rr-g-row__more hover:underline" href={entry.connectionId ? `/explore?connection=${encodeURIComponent(entry.connectionId)}` : "/explore"}>
              <span className="rr-g-second">{moreWords.includes(" · ") ? <SourceName value={moreWords} /> : moreWords}</span>
            </a>
          ) : null}
        </Fragment>
      );
    });
  }
  return (
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      <RecordRunOpenScope>{content}</RecordRunOpenScope>
    </RowGroup>
  );
}
