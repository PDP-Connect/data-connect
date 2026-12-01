// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatRelative, humanRecordTitle } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { Fragment, type ReactNode } from "react";
import { isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { dayLabel, personDay } from "../../history/day-cut.ts";
import { ConnectorMark } from "../connector-mark.tsx";
import { EmptyRows, Row, RowGroup } from "../row.tsx";
import { homeNewRecords } from "./home-copy.ts";

export function recentSourceDays(entries: ExplorerFeedEntry[], offset: number) {
  const rows = entries.filter(entry => isMixedFeedRow(entry));
  const visible = rows.length ? rows : entries.filter(entry => entry.feedRole === "part");
  const groups = new Map<string, { day: string; latest: ExplorerFeedEntry; count: number }>();
  for (const entry of visible) {
    const at = Date.parse(entry.emittedAt);
    if (!Number.isFinite(at)) {
      continue;
    }
    const day = personDay(at, offset);
    const key = JSON.stringify([entry.connectionId ?? entry.connectorId, day]);
    const group = groups.get(key);
    if (group) {
      group.count += 1;
      if (at > Date.parse(group.latest.emittedAt)) {
        group.latest = entry;
      }
    } else {
      groups.set(key, { day, latest: entry, count: 1 });
    }
  }
  return [...groups.entries()].sort(([, left], [, right]) =>
    Date.parse(right.latest.emittedAt) - Date.parse(left.latest.emittedAt)
  ).slice(0, 5);
}

/** The timeline page is a sample in record-date order, so a clipped read gives lower bounds on ingestion-day counts. */
export function NewRecords({ entries, failed, hasMore = false, now, timezoneOffset }: {
  entries: ExplorerFeedEntry[];
  failed: boolean;
  hasMore?: boolean;
  now: number;
  timezoneOffset: number;
}) {
  const offset = -timezoneOffset;
  const visible = recentSourceDays(entries, offset);
  let content: ReactNode;
  if (failed) {
    content = <EmptyRows note="Couldn’t load new records." add={{ label: "Try again", href: "/" }} />;
  } else if (visible.length === 0) {
    content = <EmptyRows note="Your newest records will appear here." />;
  } else {
    content = visible.map(([key, { day, latest, count }], index) => {
      const name = latest.connectionDisplayName ?? "Data source";
      const connection = encodeURIComponent(latest.connectionId ?? latest.connectorId);
      const single = count === 1 && !hasMore;
      const title = single ? humanRecordTitle(latest.preview?.title) : undefined;
      const href = single
        ? `/sources/${connection}/${encodeURIComponent(latest.stream)}/${encodeURIComponent(latest.recordId)}`
        : `/explore?connection=${connection}`;
      return (
        <Fragment key={key}>
          {day === visible[index - 1]?.[1].day ? null : (
            <p className="rr-g-record-day">{dayLabel(day, offset, now)}</p>
          )}
          <Row
            href={href}
            mark={<ConnectorMark connectorId={latest.connectorId} name={name} />}
            name={name}
            second={title ?? homeNewRecords(count, hasMore)}
            time={formatRelative(new Date(latest.emittedAt), now)}
          />
        </Fragment>
      );
    });
  }
  return (
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      {content}
    </RowGroup>
  );
}
