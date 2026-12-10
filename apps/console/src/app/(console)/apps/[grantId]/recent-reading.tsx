// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { AppReadRecordRows, AppReadRecordsUnavailable } from "../../components/app-read-records.tsx";
import type { AppAccess } from "../app-access.ts";
import { matchesSource } from "../app-reading.ts";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import Link from "next/link";
import { useState } from "react";
import { appDayHref, ReadDayLines } from "../../activity/activity-view.tsx";
import { dayLabel } from "../../history/day-cut.ts";
import type { NamedAppDay } from "../../history/history-apps.ts";
import type { HistorySource } from "../../history/source-names.ts";
export function recentReadingEmptyLine(app?: Pick<AppAccess, "state" | "lastRead" | "lastLooked">) {
  if (!app || app.lastRead) {
    return "No recent reading to show.";
  }
  // An app that asked what it can read has made a call: it has read no records, which is not "has not read anything".
  if (app.lastLooked) {
    return "It has looked at what it can read, but has read no records yet.";
  }
  return app.state === "stopped" ? "No reading is recorded from when it had access." : "It has not read anything yet.";
}
export function RecentReading({
  rows,
  records = [],
  recordsFailed = false,
  now,
  sources,
  offset,
  language,
  timeZone,
  demo,
  app,
}: {
  rows: NamedAppDay[];
  records?: ExplorerFeedEntry[];
  recordsFailed?: boolean;
  now?: number;
  sources: HistorySource[];
  offset: number;
  /** The person's language, for every date on the page. */
  language: string;
  /** The browser's named zone, when it reported one; `offset` otherwise. */
  timeZone?: string | undefined;
  demo?: string;
  app?: Pick<AppAccess,"state"|"lastRead"|"lastLooked"|"hrefId">;
}) {
  // One reading of the clock for this view, unless the page sent the moment it was read.
  const [shownAt] = useState(() => Date.now());
  if (!(rows.length || records.length || recordsFailed)) {
    return <RowGroup label="What it has read lately"><EmptyRows note={recentReadingEmptyLine(app)} /></RowGroup>;
  }
  const appId = app?.hrefId ?? rows[0]?.app.hrefId;
  const activityLink = appId ? (
    <Link href={`/activity?app=${encodeURIComponent(appId)}${demo ? "&demo=app" : ""}`}>All activity</Link>
  ) : null;
  return (
    <RowGroup
      action={rows.length && !recordsFailed ? activityLink : undefined}
      label="What it has read lately"
    >
      <AppReadRecordRows language={language} records={records} now={now ?? shownAt} zone={timeZone ?? offset} />
      {rows.slice(0, 5).map((row) => (
        <Row
          href={appDayHref(row, demo)}
          key={row.day}
          name={`${dayLabel(row.day, offset, language)} · read your data ${row.reads === 1 ? "once" : countWords(row.reads, { one: "time", other: "times" }, language)}`}
          second={(
            <ReadDayLines
              row={row}
              sources={sources}
              sourceLabel={(read) => {
                const [access, other] = row.app.sourceAccess.filter((source) => matchesSource(read, source, row.app.sourceAccess));
                return !other && access?.name ? access.name : "A data source";
              }}
            />
          )}
        />
      ))}
      {recordsFailed ? (
        <div className="rr-g-stack">
          <AppReadRecordsUnavailable />
          <p className="rr-g-second underline">{activityLink}</p>
        </div>
      ) : null}
    </RowGroup>
  );
}
