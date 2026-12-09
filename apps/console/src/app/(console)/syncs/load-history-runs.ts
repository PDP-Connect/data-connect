// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {
  listSyncHistory,
  type SyncDay,
  type SyncEntry,
} from "../lib/ref-client.ts"
import { historyQueryZone, type PersonZone } from "../history/day-cut.ts"
import {
  practiceEnabled,
  practiceNow,
  syncDayPractice,
} from "../history/practice.ts"
export async function loadHistoryRuns(
  days: SyncDay[],
  offset: number,
  demo?: string,
  zone: PersonZone = offset
) {
  const pages = await Promise.all(
    days.map(async row => ({
      row,
      history: practiceEnabled(demo)
        ? syncDayPractice(
            "history-day",
            offset,
            practiceNow(row.day, offset),
            row.connection_id,
            demo
          )
        : await listSyncHistory({
            day: row.day,
            first: row.day,
            last: row.day,
            ...historyQueryZone(offset, zone),
            connection_id: row.connection_id,
            limit: 50,
          }),
    }))
  )
  return {
    runs: pages.flatMap(({ history }) =>
      history.mode === "syncs" ? history.data : []
    ) as SyncEntry[],
    moreRuns: pages
      .filter(({ history }) => history.has_more)
      .map(({ row }) => ({ day: row.day, connection_id: row.connection_id })),
  }
}
