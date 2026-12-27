// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { SyncDay, SyncEntry } from "../lib/ref-client.ts"
import {
  practiceEnabled,
  practiceNow,
  syncDayPractice,
} from "../history/practice.ts"
/** The same rule as a day's (`syncDayProblem`), for one sync. */
function syncProblem(run: SyncEntry): boolean {
  return ["failed", "stopped", "interrupted", "could_not_start"].includes(run.outcome) || Boolean(run.missing?.length)
}

/** The syncs that these days carry (`with_syncs`). With `onlyProblems`, a day with one problem keeps only that sync, and a day left with none is dropped from `days`. */
export function loadHistoryRuns<Day extends SyncDay>(
  days: Day[],
  offset: number,
  demo?: string,
  onlyProblems = false
) {
  const pages = days
    .map((row) => {
      const practice = practiceEnabled(demo)
        ? syncDayPractice("history-day", offset, practiceNow(row.day, offset), row.connection_id, demo)
        : null
      const syncs = practice ? (practice.mode === "syncs" ? practice.data : []) : row.syncs ?? []
      return {
        row,
        runs: syncs.filter((run) => !onlyProblems || syncProblem(run)),
        more: practice ? practice.has_more : row.more_syncs === true,
      }
    })
    .filter(({ runs, more }) => !onlyProblems || runs.length > 0 || more)
  return {
    days: pages.map(({ row }) => row),
    runs: pages.flatMap(({ runs }) => runs),
    moreRuns: pages
      .filter(({ more }) => more)
      .map(({ row }) => ({ day: row.day, connection_id: row.connection_id })),
  }
}
