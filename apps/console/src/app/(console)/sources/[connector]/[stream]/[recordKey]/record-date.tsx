"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exploreRecordCalendarDate, exploreRecordTime } from "../../../../explore/explore-presentation.ts";
import { useViewerTimeZone } from "../../../../explore/use-viewer-time-zone.ts";

export function RecordDate({ initialOffset, value, now }: { initialOffset: number; value: string; now?: number }) {
  const zone = useViewerTimeZone(initialOffset);
  return now === undefined ? exploreRecordCalendarDate(value, zone) : exploreRecordTime(value, now, zone);
}
