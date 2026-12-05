"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { useViewerTimeZone } from "../explore/use-viewer-time-zone.ts";
import { AppReadRecordRows } from "./app-read-records.tsx";

/** Record rows drawn only in the browser, dated on the viewer's own day. */
export function ViewerZoneRecordRows({ records, now }: { records: readonly ExplorerFeedEntry[]; now: number }) {
  return <AppReadRecordRows records={records} now={now} zone={useViewerTimeZone(0)} />;
}
