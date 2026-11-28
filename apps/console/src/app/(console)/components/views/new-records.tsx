// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { Fragment, useEffect, useState } from "react";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dayLabel } from "../../explore/explore-feed-grouping.ts";
import { RowGroup, EmptyRows, Row } from "../row.tsx";
import { RecordRow } from "../record-row.tsx";
export function newRecordsForToday(entries: ExplorerFeedEntry[]) {
  const recognizable = entries.filter(entry => entry.hasNameOrAmountRole !== false);
  return (recognizable.length ? recognizable : entries).slice(0, 8);
}
/** Day boundaries belong to the viewer, never to the server's timezone. */
export function NewRecords({ entries, failed }: { entries: ExplorerFeedEntry[]; failed: boolean }) {
  const [clock, setClock] = useState<{ now: number; offset: number } | null>(null);
  useEffect(() => {
    setClock({ now: Date.now(), offset: new Date().getTimezoneOffset() });
  }, []);
  const day = (value: string) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && clock ? new Date(ms - clock.offset * 60000).toISOString().slice(0, 10) : "";
  };
  const visible = newRecordsForToday(entries);
  return (
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      {failed ? (
        <EmptyRows note="This could not be loaded." add={{ label: "Try again", href: "/" }} />
      ) : !entries.length ? (
        <EmptyRows note="Your newest records will appear here." />
      ) : clock ? (
        visible.map((entry, index) => (
          <Fragment key={`${entry.connectionId}:${entry.stream}:${entry.recordId}`}>
            {index === 0 || day(entry.displayAt) !== day(visible[index - 1]!.displayAt) ? (
              <p className="rr-g-record-day">{dayLabel(day(entry.displayAt), clock.now - clock.offset * 60000)}</p>
            ) : null}
            <RecordRow entry={entry} now={clock.now} underDayHeading={day(entry.displayAt) !== day(new Date(clock.now).toISOString())} />
          </Fragment>
        ))
      ) : (
        <Row name="Loading your newest records" />
      )}
    </RowGroup>
  );
}
