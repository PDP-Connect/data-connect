// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isExcludedFromRunningSyncList } from "@pdpp/display/run-status";
import { unstable_rethrow } from "next/navigation";
import { listRuns, type RunSummary } from "../lib/ref-client.ts";
import type { HistorySource } from "../history/source-names.ts";

/** Keep the run list’s legacy live filter, including statuses that still need input. */
export function isLiveRun(run: RunSummary): boolean {
  return !isExcludedFromRunningSyncList(run.status);
}

/** More running syncs than this many pages is not a real state; stop and report the list unread. */
const MAX_RUNNING_PAGES = 20;

export async function currentRuns(sources: HistorySource[]) {
  const runs: RunSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    if (seen.size >= MAX_RUNNING_PAGES) throw new Error("Running syncs could not be read completely");
    // biome-ignore lint/performance/noAwaitInLoops: Each cursor depends on the preceding page.
    const page = await listRuns({ status: "in_progress", limit: 100, ...(cursor ? { cursor } : {}) });
    runs.push(...page.data);
    if (!page.has_more) break;
    const next = page.next_cursor;
    // More pages with no usable, unseen cursor cannot be read to the end.
    if (!next || seen.has(next)) throw new Error("Running syncs could not be read completely");
    seen.add(next);
    cursor = next;
  }
  return runs.filter(isLiveRun).map(run => ({
    id: run.run_id,
    connection: run.connector_instance_id ?? run.connection_id ?? run.source?.connection_id,
    name: sources.find(source => source.id === (run.connector_instance_id ?? run.connection_id ?? run.source?.connection_id))?.name ?? "Data source",
    needs: run.needs_input,
    at: run.first_at,
    ...(run.connector_id ? { connectorId: run.connector_id } : {}),
  }));
}

/**
 * The running-now list sits on top of the history, so a failed read must not take
 * the history down with it. Returns null when the runs could not be read; the
 * page then says so in one line. Logs the error class and message only.
 */
export async function currentRunsOrUnread(sources: HistorySource[]) {
  try { return await currentRuns(sources); }
  catch (error) {
    unstable_rethrow(error);
    console.warn(`sync history: running syncs not read: ${error instanceof Error ? `${error.name}: ${error.message}` : "non-Error value thrown"}`);
    return null;
  }
}
