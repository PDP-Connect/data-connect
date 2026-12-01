// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Fragment } from "react";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { exploreRecordTitle, isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { humanizeFieldLabel } from "@pdpp/display";
import { dayLabel } from "../../explore/explore-feed-grouping.ts";
import { RowGroup, EmptyRows } from "../row.tsx";
import { RecordRow } from "../record-row.tsx";
export function newRecordsForToday(entries: ExplorerFeedEntry[], offset = 0) {
  const rows = entries.filter(entry => isMixedFeedRow(entry));
  const day = (entry: ExplorerFeedEntry) => Number.isFinite(Date.parse(entry.displayAt)) ? new Date(Date.parse(entry.displayAt) - offset * 60000).toISOString().slice(0, 10) : "";
  const fallback = (entry: ExplorerFeedEntry) => exploreRecordTitle(entry) === (entry.recordLabel ?? humanizeFieldLabel(entry.stream));
  return (rows.length ? rows : entries.filter(entry => entry.feedRole === "part")).slice().sort((a,b) => day(a) === day(b) ? Number(fallback(a)) - Number(fallback(b)) : Date.parse(b.displayAt) - Date.parse(a.displayAt)).slice(0, 8);
}
/** Day boundaries belong to the viewer, never to the server's timezone. */
export function NewRecords({ entries, failed, now, timezoneOffset }: { entries: ExplorerFeedEntry[]; failed: boolean; now: number; timezoneOffset: number }) {
  const day = (value: string) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms - timezoneOffset * 60000).toISOString().slice(0, 10) : "";
  };
  const visible = newRecordsForToday(entries, timezoneOffset);
  return (
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      {failed ? (
        <EmptyRows note="Couldn’t load new records." add={{ label: "Try again", href: "/" }} />
      ) : !visible.length ? (
        <EmptyRows note="Your newest records will appear here." />
      ) : (
        visible.map((entry, index) => (
          <Fragment key={`${entry.connectionId}:${entry.stream}:${entry.recordId}`}>
            {index === 0 || day(entry.displayAt) !== day(visible[index - 1]!.displayAt) ? (
              <p className="rr-g-record-day">{dayLabel(day(entry.displayAt), now - timezoneOffset * 60000)}</p>
            ) : null}
            <RecordRow entry={entry} now={now} underDayHeading={day(entry.displayAt) !== day(new Date(now).toISOString())} />
          </Fragment>
        ))
      )}
    </RowGroup>
  );
}
