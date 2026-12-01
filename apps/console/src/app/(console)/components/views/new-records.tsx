// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { Fragment, type ReactNode } from "react";
import { isMixedFeedRow } from "../../explore/explore-presentation.ts";
import { clockLabel, dayLabel, personDay } from "../../history/day-cut.ts";
import { RecordRow } from "../record-row.tsx";
import { EmptyRows, RowGroup } from "../row.tsx";
import { HOME_RECORD_ROW_LIMIT, homeMoreRecords } from "./home-copy.ts";

export const HOME_RECORD_SAMPLE = 32;
const SOURCE_DAY_ROW_LIMIT = 2;

function sourceDayKey(entry: ExplorerFeedEntry, day: string): string {
  return JSON.stringify([entry.connectionId ?? entry.connectorId, day]);
}

export function homeRecordRows(entries: ExplorerFeedEntry[], offset: number, hiddenKinds: readonly { connectionId: string; stream: string }[] = []) {
  const hidden = new Set(hiddenKinds.map(choice => JSON.stringify([choice.connectionId, choice.stream])))
  const eligible = entries.filter(entry => isMixedFeedRow(entry) && Number.isFinite(Date.parse(entry.displayAt)) && !hidden.has(JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream])))
  const sample = eligible.slice(0, HOME_RECORD_SAMPLE)
    .sort((left, right) => Date.parse(right.displayAt) - Date.parse(left.displayAt));
  const groups = new Map<string, { total: number; shown: number; lastShown: ExplorerFeedEntry | null }>();
  const visible: { day: string; entry: ExplorerFeedEntry; key: string }[] = [];

  for (const entry of sample) {
    const day = personDay(entry.displayAt, offset);
    const key = sourceDayKey(entry, day);
    let group = groups.get(key);
    if (!group) {
      group = { total: 0, shown: 0, lastShown: null };
      groups.set(key, group);
    }
    group.total += 1;
    if (visible.length < HOME_RECORD_ROW_LIMIT && group.shown < SOURCE_DAY_ROW_LIMIT) {
      group.shown += 1;
      group.lastShown = entry;
      visible.push({ day, entry, key });
    }
  }

  // The response is ordered by record time. A page-level has_more flag cannot
  // say which source or day is missing a record. One extra eligible row can.
  const next = eligible[HOME_RECORD_SAMPLE];
  const incompleteKey = next && isMixedFeedRow(next) && Number.isFinite(Date.parse(next.displayAt))
    ? sourceDayKey(next, personDay(next.displayAt, offset)) : null;

  return visible.map(({ day, entry, key }) => {
    const group = groups.get(key);
    const lastForSourceDay = group?.lastShown === entry;
    const unshown = lastForSourceDay ? group.total - group.shown : 0;
    const knownExtra = lastForSourceDay && key === incompleteKey;
    return { day, entry, more: unshown || Number(knownExtra), partial: unshown > 0 && knownExtra };
  });
}

export function NewRecords({ entries, failed, hiddenKinds = [], now, timezoneOffset }: {
  entries: ExplorerFeedEntry[];
  failed: boolean;
  hiddenKinds?: readonly { connectionId: string; stream: string }[];
  now: number;
  timezoneOffset: number;
}) {
  const offset = -timezoneOffset;
  const rows = homeRecordRows(entries, offset, hiddenKinds);
  let content: ReactNode;
  if (failed) {
    content = <EmptyRows note="Couldn’t load new records." add={{ label: "Try again", href: "/" }} />;
  } else if (rows.length === 0) {
    // Records that exist but cannot lead Home are not "coming"; Explore still reaches them.
    content = <EmptyRows note={entries.length > 0 ? "Nothing new to show today." : "Your newest records will appear here."} />;
  } else {
    content = rows.map(({ day, entry, more, partial }, index) => (
      <Fragment key={JSON.stringify([entry.connectionId ?? entry.connectorId, entry.stream, entry.recordId])}>
        {day === rows[index - 1]?.day ? null : (
          <p className="rr-g-record-day">{dayLabel(day, offset, now)}</p>
        )}
        <RecordRow entry={entry} now={now} clockTime={clockLabel(entry.displayAt, offset)} detail={entry.preview?.author} />
        {more ? (
          <a className="rr-g-row__more hover:underline" href={entry.connectionId ? `/explore?connection=${encodeURIComponent(entry.connectionId)}` : "/explore"}>
            <span className="rr-g-second">{homeMoreRecords(more, entry.connectionDisplayName ?? "this data source", partial)}</span>
          </a>
        ) : null}
      </Fragment>
    ));
  }
  return (
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      {content}
    </RowGroup>
  );
}
