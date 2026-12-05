// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exploreRecordCalendarDate, exploreRecordTime } from "../../../../explore/explore-presentation.ts";
import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";

/**
 * A record's date, read in the person's own zone. The zone is an input, never read from the browser here:
 * the server render and the hydrated render are the same text, and it is the zone the part rows beside it use.
 */
export function RecordDate({ zone, value, now }: { zone: ViewerTimeZone; value: string; now?: number }) {
  return now === undefined ? exploreRecordCalendarDate(value, zone) : exploreRecordTime(value, now, zone);
}
