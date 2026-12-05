// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel, type PreviewKind, type RecordPreview, rowPrimary } from "@pdpp/display";
import { exploreRecordTitle } from "../../../../explore/explore-presentation.ts";
import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";

/**
 * The preview the record page's title is drawn from, using the exact title rule
 * Explore uses for a kind row.
 */
export function recordTitlePreview(
  preview: RecordPreview | null,
  kind: PreviewKind,
  streamName: string,
  recordLabel: string | undefined,
  /** What a record with no text of its own is named from: the date it is from, else its source. */
  from: { displayAt?: string | undefined; sourceName?: string | undefined; zone: ViewerTimeZone }
): RecordPreview {
  const title = exploreRecordTitle({ connectionDisplayName: from.sourceName, displayAt: from.displayAt, preview: preview ?? undefined, recordLabel, stream: streamName, zone: from.zone });
  return {
    ...preview,
    kind,
    title,
  };
}

/** The last breadcrumb: the record's title, or none when it repeats the kind crumb. */
export function recordCrumbLabel(titlePreview: RecordPreview, streamName: string): string | null {
  const title = rowPrimary(titlePreview);
  return title === humanizeFieldLabel(streamName) ? null : title;
}
