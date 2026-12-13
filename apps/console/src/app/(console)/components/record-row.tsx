// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readStoredTime } from "@pdpp/display/date-words";
import { formatReadRelativeTime } from "@pdpp/display/relative-time";
import type { ReactNode } from "react";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import type { PersonZone } from "../history/day-cut.ts";
import { formatAddedDate, recordCopyTimestamp } from "../lib/record-timestamps.ts";
import { recordClockLabel, recordTimeValue } from "../explore/record-calendar-day.ts";
import { exploreRecordRow, exploreRecordSecond, exploreRecordTime, presentRecordRowDate, recordLead, recordSenderLine } from "../explore/explore-presentation.ts";
import { Row } from "./row.tsx";
import { ConnectorMark } from "./connector-mark.tsx";
/** Same namer as Explore; undeclared generic fields never become a raw-data headline. */
export function RecordRow({ entry, language, now, zone, underDayHeading = false, timeLabel, detail, account, hideKind, hideMark = false, sourceList = false, hideSource = false }: {
  entry: ExplorerFeedEntry;
  /** The person's language: the date a record is from is written in it. */
  language: string;
  now: number;
  /** The person's own zone, so a record's date is the day it was on for them. */
  zone: PersonZone;
  underDayHeading?: boolean;
  timeLabel?: string | null | undefined;
  detail?: string | undefined;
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
  const row = exploreRecordRow({ ...entry, displayAt, hideSource }, now, zone, language);
  const displayTime = readStoredTime(displayAt);
  const time = displayTime.kind === "calendar-day" || displayTime.kind === "wall-time"
    ? row.time
    : formatReadRelativeTime(displayTime, { language, now, zone });
  const copyAt = recordCopyTimestamp(entry);
  const groupedClock = underDayHeading ? recordClockLabel(copyAt ?? displayAt, zone, language) : null;
  const date = underDayHeading
    ? {
      dateTime: copyAt ?? entry.placement?.at ?? null,
      label: copyAt ? formatAddedDate(copyAt, zone, language, now, groupedClock) || null : groupedClock,
    }
    : presentRecordRowDate({
      displayAt, placement: entry.placement, displayIsSemantic: entry.eventAt ? true : entry.displayIsSemantic, legacyEventAt: entry.preview?.eventAt,
      fallbackLabel: timeLabel === undefined ? time : timeLabel,
      language, now, zone, showInstant: timeLabel === undefined,
    });
  const subtitle = sourceList ? row.subtitle : undefined;
  const senderLine = sourceList ? undefined : recordSenderLine(entry);
  const legacyDetail = detail?.includes("@") ? undefined : detail;
  const second = senderLine ?? legacyDetail ?? subtitle ?? exploreRecordSecond(entry, { account: hideSource ? undefined : account === undefined ? entry.sourceName ?? entry.connectionDisplayName ?? "Data source" : account ?? undefined, hideKind });
  const lead = senderLine === undefined && legacyDetail === undefined && subtitle === undefined ? recordLead(entry) : undefined;
  return (
    <Row
      name={<span className="rr-g-record-name">{row.title}</span>}
      second={lead ? <span className={lead.muted ? "rr-g-record-second text-muted-foreground" : "rr-g-record-second"} title={lead.text}>{lead.text}</span> : second === undefined ? undefined : <span className="rr-g-record-second" title={second}>{second}</span>}
      oneLine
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
export function RecordRunRow({ at, copyAt, connectorId, label, language, now, open, source, zone, hideMark = false, underDayHeading = false, children }: {
  /** The newest record's time. */
  at: string;
  /** The run's newest record was placed by when it was added, not when it happened. */
  copyAt?: string | undefined;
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
  children: ReactNode;
}) {
  const clock = underDayHeading ? recordClockLabel(copyAt ?? at, zone, language) : undefined;
  const time = copyAt ? formatAddedDate(copyAt, zone, language, now, clock)
    : underDayHeading ? clock : exploreRecordTime(at, now, zone, language);
  return (
    <details className="rr-g-run" open={open}>
      <summary className="rr-g-run__summary">
        <Row
          name={<span className="rr-g-record-name">{label}</span>}
          second={<span className="rr-g-record-second">Show them</span>}
          oneLine
          mark={hideMark ? undefined : <ConnectorMark connectorId={connectorId} name={source} />}
          time={<span>{time}</span>}
        />
      </summary>
      {children}
    </details>
  );
}
