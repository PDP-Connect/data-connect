// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { listRuns, type RunSummary } from "../lib/ref-client.ts";
import type { HistorySource } from "../history/source-names.ts";

function isLiveRun(run: RunSummary): boolean {
  return !["cancelled", "completed", "deferred", "failed", "rejected", "succeeded"].includes(run.status);
}

export async function currentRuns(sources: HistorySource[]) {
  const runs: RunSummary[] = [];
  let cursor: string | undefined;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: Each cursor depends on the preceding page.
    const page = await listRuns({ status: "in_progress", limit: 100, ...(cursor ? { cursor } : {}) });
    runs.push(...page.data);
    if (page.has_more && !page.next_cursor) {
      throw new Error("Running syncs could not be read completely");
    }
    const next = page.has_more ? page.next_cursor ?? undefined : undefined;
    if (next !== undefined && next === cursor) throw new Error("Running syncs could not be read completely");
    cursor = next;
  } while (cursor);
  return runs.filter(isLiveRun).map(run => ({
    id: run.run_id,
    connection: run.connector_instance_id ?? run.connection_id ?? run.source?.connection_id,
    name: sources.find(source => source.id === (run.connector_instance_id ?? run.connection_id ?? run.source?.connection_id))?.name ?? "Data source",
    needs: run.needs_input,
    at: run.first_at,
  }));
}

/**
 * The running-now list is secondary to the history, so a failed read leaves it
 * empty instead of blanking the page. The failure is logged (class and message
 * only) so it shows in the server log.
 */
export async function currentRunsOrNone(sources: HistorySource[]) {
  try { return await currentRuns(sources); }
  catch (error) {
    unstable_rethrow(error);
    console.warn(`sync history: running syncs not read: ${describeError(error)}`);
    return [];
  }
}

export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : "non-Error value thrown";
}
