// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatRelative } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { exploreRecordRow, exploreRecordSecond, isBareKindTitle } from "../explore/explore-presentation.ts";
import { Row } from "./row.tsx";
import { ConnectorMark } from "./connector-mark.tsx";
/** Same namer as Explore; undeclared generic fields never become a raw-data headline. */
export function RecordRow({ entry, now, underDayHeading = false, clockTime, detail, kindSentence }: {
  entry: ExplorerFeedEntry;
  now: number;
  underDayHeading?: boolean;
  clockTime?: string;
  detail?: string | undefined;
  /** What the record's kind says when the record has no title of its own; used only then. */
  kindSentence?: string | undefined;
}) {
  const row = exploreRecordRow(entry, now);
  const relativeTime = Number.isFinite(Date.parse(entry.displayAt))
    ? formatRelative(new Date(entry.displayAt), now)
    : "Unknown time";
  const time = underDayHeading ? null : relativeTime;
  const second = detail ?? exploreRecordSecond(entry);
  return (
    <Row
      name={kindSentence && isBareKindTitle(entry) ? <span>{kindSentence}</span> : <span className="rr-g-record-name">{row.title}</span>}
      second={<span title={second}>{second}</span>}
      mark={<ConnectorMark connectorId={entry.connectorId} name={row.source} />}
      href={`/sources/${encodeURIComponent(entry.connectionId ?? entry.connectorId)}/${encodeURIComponent(entry.stream)}/${encodeURIComponent(entry.recordId)}`}
      time={
        <span>
          {entry.preview?.amount && entry.preview.amountHasCurrency !== false ? <span className="rr-g-record-figure">{entry.preview.amount}</span> : null}
          {clockTime ?? time}
        </span>
      }
    />
  );
}
