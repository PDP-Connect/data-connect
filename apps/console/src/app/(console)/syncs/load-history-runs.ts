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
/** The same rule as a day's (`syncDayProblem`), for one sync. */
function syncProblem(run: SyncEntry): boolean {
  return ["failed", "stopped", "interrupted", "could_not_start"].includes(run.outcome) || Boolean(run.missing?.length)
}

/** The syncs of these days. With `onlyProblems`, a day with one problem keeps only that sync, and a day left with none is dropped from `days`. */
export async function loadHistoryRuns<Day extends SyncDay>(
  days: Day[],
  offset: number,
  demo?: string,
  zone: PersonZone = offset,
  onlyProblems = false
) {
  const loaded = await Promise.all(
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
  const pages = loaded
    .map(({ row, history }) => ({
      row,
      runs: (history.mode === "syncs" ? history.data : []).filter(run => !onlyProblems || syncProblem(run)),
      more: history.has_more,
    }))
    .filter(({ runs, more }) => !onlyProblems || runs.length > 0 || more)
  return {
    days: pages.map(({ row }) => row),
    runs: pages.flatMap(({ runs }) => runs),
    moreRuns: pages
      .filter(({ more }) => more)
      .map(({ row }) => ({ day: row.day, connection_id: row.connection_id })),
  }
}
