// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatRelative } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { exploreRecordRow } from "../explore/explore-presentation.ts";
import { Row } from "./row.tsx";
import { ConnectorMark } from "./connector-mark.tsx";
/** Same namer as Explore; undeclared generic fields never become a raw-data headline. */
export function RecordRow({ entry, now, underDayHeading = false }: { entry: ExplorerFeedEntry; now: number; underDayHeading?: boolean }) {
  const row = exploreRecordRow(entry, now);
  const named = row.title !== (entry.recordLabel ?? row.kind);
  return (
    <Row
      name={row.title}
      second={entry.snippet && entry.snippet.trim() !== row.title.trim() ? entry.snippet : named ? `${row.kind} · ${row.source}` : row.source}
      mark={<ConnectorMark connectorId={entry.connectorId} name={row.source} />}
      href={`/sources/${encodeURIComponent(entry.connectionId ?? entry.connectorId)}/${encodeURIComponent(entry.stream)}/${encodeURIComponent(entry.recordId)}`}
      time={
        <span>
          {entry.preview?.amount && entry.preview.amountHasCurrency !== false ? <span className="rr-g-record-figure">{entry.preview.amount}</span> : null}
          {underDayHeading ? null : Number.isFinite(Date.parse(entry.displayAt))
            ? formatRelative(new Date(entry.displayAt), now)
            : "Unknown time"}
        </span>
      }
    />
  );
}
