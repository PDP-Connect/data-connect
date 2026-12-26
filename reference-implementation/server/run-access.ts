// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose run an id names, answered once for both doors: the signed-in pages
 * (`/_ref/runs/*`) and a person's own agent (`/v1/owner/runs/*`).
 */

import { listSpineEventsPage } from "../lib/spine.ts";
import type { PersonScope } from "./person-scope.ts";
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
