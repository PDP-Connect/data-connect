// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { hasSourceAddress, SourceName } from "../../../components/source-name.tsx";
import { readStoredTime } from "@pdpp/display/date-words";
import { formatReadRelativeTime } from "@pdpp/display/relative-time";
import type { ReactNode } from "react";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import type { PersonZone } from "../history/day-cut.ts";
import { recordClockLabel, recordTimeValue } from "../explore/record-calendar-day.ts";
import { ROW_TITLE_MAX_CHARS, exploreRecordRow, exploreRecordSecondParts, exploreRecordTime, presentRecordRowDate, recordLead } from "../explore/explore-presentation.ts";
import { Row } from "./row.tsx";
import { ConnectorMark } from "./connector-mark.tsx";
import { RecordRunDisclosure } from "./record-run-disclosure.tsx";
export function recordRunMemberIds(run: readonly ExplorerFeedEntry[]): string[] {
  return run.map(entry => JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId]));
}
/** Same namer as Explore; undeclared generic fields never become a raw-data headline. */
export function RecordRow({ entry, language, now, zone, underDayHeading = false, timeLabel, account, hideKind, hideMark = false, sourceList = false, hideSource = false }: {
  entry: ExplorerFeedEntry;
  /** The person's language: the date a record is from is written in it. */
  language: string;
  now: number;
  /** The person's own zone, so a record's date is the day it was on for them. */
  zone: PersonZone;
  underDayHeading?: boolean;
  timeLabel?: string | null;
  /** Whose it is: the source's plain name and, only when the person has two accounts of that source, the account beside it. null when the list already says it. Left out, the source's plain name. */
  account?: string | null | undefined;
  /** A list of one source's records says whose they are once; its rows carry no icon. Mixed lists keep it. */
  hideMark?: boolean;
  /** The list explicitly limits all its rows to one connection. */
  hideSource?: boolean;
  /** The page already says which kind this is (a kind is chosen), so the second line does not. */
  hideKind?: boolean;
  /** The source's own list shows its declared date and sender directly under the title. */
  sourceList?: boolean;
}) {
  const displayAt = recordTimeValue(entry);
  const row = exploreRecordRow({ ...entry, displayAt, hideSource }, now, zone, language, ROW_TITLE_MAX_CHARS);
  const displayTime = readStoredTime(displayAt);
  const time = underDayHeading
    ? recordClockLabel(displayAt, zone, language)
    : displayTime.kind === "calendar-day" || displayTime.kind === "wall-time"
      ? row.time
      : formatReadRelativeTime(displayTime, { language, now, zone });
  const date = presentRecordRowDate({
    displayAt, placement: entry.placement, legacyEventAt: entry.preview?.eventAt,
    fallbackLabel: timeLabel === undefined ? time : timeLabel,
    language, now, zone, showInstant: !underDayHeading && timeLabel === undefined,
  });
  // A source list keeps a declared sender and date when the page already names the kind and source.
  const subtitle = sourceList ? row.subtitle : undefined;
  const sourceName = hideSource ? undefined : account === undefined ? entry.sourceName ?? entry.connectionDisplayName ?? "Data source" : account ?? undefined;
  const { context, preview } = exploreRecordSecondParts(entry, { account: sourceName, hideKind });
  const lead = subtitle === undefined && !entry.preview?.author && !entry.preview?.declaredAuthor ? recordLead(entry) : undefined;
  // A record without text of its own still says whose it is, like every other row.
  const said = lead?.text ?? preview;
  const saidClass = lead?.muted ? "rr-g-record-second text-muted-foreground" : "rr-g-record-second";
  const second = subtitle ?? ([context, said].filter(Boolean).join(" · ") || undefined);
  const wrapsSourceName = subtitle === undefined && context !== undefined && (sourceName?.includes(" · ") || hasSourceAddress(context));
  return (
    <Row
      name={<span className="rr-g-record-name">{row.title}</span>}
      second={wrapsSourceName ? <>
        <span className="rr-g-record-second rr-g-record-second--source" title={context}><SourceName value={context} /></span>
        {said ? <span className={saidClass} title={said}><span className="rr-g-record-preview-separator">{" · "}</span>{said}</span> : null}
      </> : second === undefined ? undefined : <span className={saidClass} title={second}>{second}</span>}
      oneLine={!wrapsSourceName}
      mark={hideMark || hideSource ? undefined : <ConnectorMark connectorId={entry.connectorId} name={row.source} />}
      href={dashboardRoutes.record(entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId)}
      time={
        <span>
          {entry.preview?.amount && entry.preview.amountHasCurrency !== false ? <span className="rr-g-record-figure">{entry.preview.amount}</span> : null}
          {date.dateTime && date.label ? <time dateTime={date.dateTime}>{date.label}</time> : date.label}
        </span>
      }
    />
  );
}

/**
 * Consecutive records that would all read "<Kind> from <date>", as one row. It opens in place to the
 * records themselves (`children`), so none of them becomes unreachable.
 */
export function RecordRunRow({ at, connectorId, label, language, now, open, source, zone, hideMark = false, underDayHeading = false, memberIds, children }: {
  /** The newest record's time. */
  at: string;
  connectorId: string;
  label: string;
  language: string;
  now: number;
  /** The source's plain name. */
  source: string;
  /** The person's own zone: the day the run's time reads in. */
  zone: PersonZone;
  hideMark?: boolean;
  underDayHeading?: boolean;
  /** Held open while one of its records is the selected one, so keyboard selection never lands on a hidden row. */
  open?: boolean;
  memberIds?: readonly string[];
  children: ReactNode;
}) {
  const time = underDayHeading ? recordClockLabel(at, zone, language) : exploreRecordTime(at, now, zone, language);
  return (
    <RecordRunDisclosure memberIds={memberIds} open={open} summary={
        <Row
          name={<span className="rr-g-record-name">{label}</span>}
          second={<span className="rr-g-record-second">Show them</span>}
          oneLine
          mark={hideMark ? undefined : <ConnectorMark connectorId={connectorId} name={source} />}
          time={time ? <span>{time}</span> : undefined}
        />
      }>
      {children}
    </RecordRunDisclosure>
  );
}
