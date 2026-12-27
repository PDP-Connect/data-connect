// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose run an id names, and how that person's run is stopped. Answered once for
 * both doors: the signed-in pages (`/_ref/runs/*`) and a person's own agent
 * (`/v1/owner/runs/*`).
 */

import { getRunTerminalStatus, listSpineEventsPage } from "../lib/spine.ts";
import type { PersonScope } from "./person-scope.ts";
import type { RunCancelController, RunCancelResult } from "./routes/run-cancel.ts";
import type { PeopleStore } from "./stores/people-store.ts";

/** The person asking, by the id their checked credential resolved to. */
export type RunReader = Pick<PersonScope, "personId">;

export interface RunAccessSources {
  /** The person a run was admitted for while it is in flight; it covers the time before the first event is stored. */
  readonly activeRunOwner: (runId: string) => string | null | undefined;
  readonly people: Pick<PeopleStore, "findBySubject">;
}

/** True when the run is this person's. A run of someone else and a run nobody has both answer false. */
export async function personCanAccessRun(sources: RunAccessSources, runId: string, reader: RunReader): Promise<boolean> {
  const activeOwner = sources.activeRunOwner(runId);
  if (activeOwner) {
    const person = await sources.people.findBySubject(reader.personId);
    return Boolean(person && person.removedAt === null && activeOwner === person.subjectId);
  }
  const page = await listSpineEventsPage("run", runId, { limit: 1, subjectId: reader.personId });
  return page.events.length > 0;
}

export interface RunStopSources extends Pick<RunAccessSources, "activeRunOwner"> {
  readonly controller: RunCancelController | null | undefined;
  /** Asks the scheduler, which keeps the runs it started itself: the controller does not know them. */
  readonly stopScheduledRun?: ((runId: string, reader: RunReader) => unknown) | undefined;
}

/** Stops one of this person's runs, whether a person or the schedule started it. The caller has checked that it is theirs. */
export async function stopRun(sources: RunStopSources, runId: string, reader: RunReader): Promise<RunCancelResult> {
  if (sources.controller && sources.activeRunOwner(runId) === reader.personId) {
    return await sources.controller.cancelRun(runId, reader.personId);
  }
  const scheduled = (await sources.stopScheduledRun?.(runId, reader)) as RunCancelResult | null | undefined;
  if (scheduled && scheduled.status !== "no_active_run") {
    return scheduled;
  }
  const terminal = await getRunTerminalStatus(runId, reader.personId);
  return { run_id: runId, status: terminal ? "already_terminal" : "no_active_run" };
}
