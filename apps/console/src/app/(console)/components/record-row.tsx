// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readStoredTime } from "@pdpp/display/date-words";
import { formatReadRelativeTime } from "@pdpp/display/relative-time";
import type { ReactNode } from "react";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import type { PersonZone } from "../history/day-cut.ts";
import { declaredRecordDateTime, recordTimeValue } from "../explore/record-calendar-day.ts";
import { exploreRecordRow, exploreRecordSecond, exploreRecordTime, recordLead } from "../explore/explore-presentation.ts";
import { SourceName } from "../../../components/source-name.tsx";
import { Row } from "./row.tsx";
import { ConnectorMark } from "./connector-mark.tsx";
/** Same namer as Explore; undeclared generic fields never become a raw-data headline. */
export function RecordRow({ entry, language, now, zone, underDayHeading = false, timeLabel, detail, account, hideKind, hideMark = false }: {
  entry: ExplorerFeedEntry;
  /** The person's language: the date a record is from is written in it. */
  language: string;
  now: number;
  /** The person's own zone, so a record's date is the day it was on for them. */
  zone: PersonZone;
  underDayHeading?: boolean;
  timeLabel?: string | null;
  detail?: string | undefined;
  /** Whose it is: the source's plain name and, only when the person has two accounts of that source, the account beside it. null when the list already says it. Left out, the source's plain name. */
  account?: string | null | undefined;
  /** A list of one source's records says whose they are once; its rows carry no icon. Mixed lists keep it. */
  hideMark?: boolean;
  /** The page already says which kind this is (a kind is chosen), so the second line does not. */
  hideKind?: boolean;
}) {
  const displayAt = recordTimeValue(entry);
  const row = exploreRecordRow({ ...entry, displayAt }, now, zone, language);
  const displayTime = readStoredTime(displayAt);
  const time = underDayHeading
    ? null
    : displayTime.kind === "calendar-day" || displayTime.kind === "wall-time"
      ? row.time
      : formatReadRelativeTime(displayTime, { language, now, zone });
  const eventTime = underDayHeading ? null : declaredRecordDateTime(entry.preview?.eventAt, zone, language);
  const accountName = account === undefined ? entry.sourceName ?? entry.connectionDisplayName ?? "Data source" : account ?? undefined;
  const second = detail ?? exploreRecordSecond(entry, { account: accountName, hideKind });
  // A second line that ends in the source's name (no record text after it) is drawn whole, wrapping at the name's own
  // punctuation; a line that carries record text after the name stays one line, cut at its end.
  const endsInName = detail === undefined && Boolean(accountName) && typeof second === "string" && second.endsWith(accountName!);
  const lead = detail === undefined ? recordLead(entry) : undefined;
  return (
    <Row
      name={<span className="rr-g-record-name">{row.title}</span>}
      second={lead ? <span className={lead.muted ? "rr-g-record-second text-muted-foreground" : "rr-g-record-second"} title={lead.text}>{lead.text}</span> : second === undefined ? undefined : <span className="rr-g-record-second" title={second}>{endsInName ? <SourceName value={second} /> : second}</span>}
      oneLine={!endsInName}
      mark={hideMark ? undefined : <ConnectorMark connectorId={entry.connectorId} name={row.source} />}
      href={dashboardRoutes.record(entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId)}
      time={
        <span>
          {entry.preview?.amount && entry.preview.amountHasCurrency !== false ? <span className="rr-g-record-figure">{entry.preview.amount}</span> : null}
          {timeLabel !== undefined ? timeLabel : eventTime ? <time dateTime={eventTime.dateTime}>{eventTime.label}</time> : time}
        </span>
      }
    />
  );
}

/**
 * Consecutive records that would all read "<Kind> from <date>", as one row. It opens in place to the
 * records themselves (`children`), so none of them becomes unreachable.
 */
export function RecordRunRow({ at, connectorId, label, language, now, open, source, zone, hideMark = false, children }: {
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
  /** Held open while one of its records is the selected one, so keyboard selection never lands on a hidden row. */
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="rr-g-run" open={open}>
      <summary className="rr-g-run__summary">
        <Row
          name={<span className="rr-g-record-name">{label}</span>}
          second={<span className="rr-g-record-second">Show them</span>}
          oneLine
          mark={hideMark ? undefined : <ConnectorMark connectorId={connectorId} name={source} />}
          time={<span>{exploreRecordTime(at, now, zone, language)}</span>}
        />
      </summary>
      {children}
    </details>
  );
}
