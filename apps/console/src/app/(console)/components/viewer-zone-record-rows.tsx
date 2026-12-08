"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ViewerTimeZone } from "../explore/record-calendar-day.ts";
import { useViewerTimeZone } from "../explore/use-viewer-time-zone.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import { AppReadRecordRows } from "./app-read-records.tsx";

/**
 * Record rows dated on the viewer's own day. `zone` is the one the server read from the person's
 * declared zone: the first paint uses it, so it matches the server's and never flashes UTC.
 */
export function ViewerZoneRecordRows({
  records,
  now,
  zone,
}: {
  records: readonly ExplorerFeedEntry[];
  now: number;
  zone: ViewerTimeZone;
}) {
  const { language } = usePersonDate();
  return <AppReadRecordRows language={language} records={records} now={now} zone={useViewerTimeZone(zone)} />;
}
