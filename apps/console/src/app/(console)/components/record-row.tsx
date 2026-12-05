// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatRelative } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import type { PersonZone } from "../history/day-cut.ts";
import { recordTimeValue, writtenRecordDay } from "../explore/record-calendar-day.ts";
import { exploreRecordRow, exploreRecordSecond } from "../explore/explore-presentation.ts";
import { Row } from "./row.tsx";
import { ConnectorMark } from "./connector-mark.tsx";
/** Same namer as Explore; undeclared generic fields never become a raw-data headline. */
export function RecordRow({ entry, now, zone, underDayHeading = false, timeLabel, detail, account, hideKind }: {
  entry: ExplorerFeedEntry;
  now: number;
  /** The person's own zone, so a record's date is the day it was on for them. */
  zone: PersonZone;
  underDayHeading?: boolean;
  timeLabel?: string | null;
  detail?: string | undefined;
  /** Whose account the record is from: a name, or null when the list says it already (one account). Left out, the source's full name. */
  account?: string | null | undefined;
  /** The page already says which kind this is (a kind is chosen), so the second line does not. */
  hideKind?: boolean;
}) {
  const displayAt = recordTimeValue(entry);
  const row = exploreRecordRow({ ...entry, displayAt }, now, zone);
  const relativeTime = Number.isFinite(Date.parse(displayAt))
    ? formatRelative(new Date(displayAt), now)
    : "Unknown time";
  const time = underDayHeading ? null : writtenRecordDay(displayAt) ? row.time : relativeTime;
  const second = detail ?? exploreRecordSecond(entry, { account: account === undefined ? entry.connectionDisplayName ?? "Data source" : account ?? undefined, hideKind });
  return (
    <Row
      name={<span className="rr-g-record-name">{row.title}</span>}
      second={second === undefined ? undefined : <span className="rr-g-record-second" title={second}>{second}</span>}
      oneLine
      mark={<ConnectorMark connectorId={entry.connectorId} name={row.source} />}
      href={dashboardRoutes.record(entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId)}
      time={
        <span>
          {entry.preview?.amount && entry.preview.amountHasCurrency !== false ? <span className="rr-g-record-figure">{entry.preview.amount}</span> : null}
          {timeLabel === undefined ? time : timeLabel}
        </span>
      }
    />
  );
}
