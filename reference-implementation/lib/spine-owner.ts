// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Filter before pagination or hydration. Events without an owner can be
 * attributed to the sole install person only while the install has no
 * history of another person, including people who were removed.
 */
export function spineOwnerPredicate(
  binding: string,
  eventTable: "spine_events" | "event" | "terminal" | "e" = "spine_events",
  joinedConnectionOwner?: string
): string {
  const connectionOwner = joinedConnectionOwner ??
    `(SELECT owner_subject_id FROM connector_instances WHERE connector_instance_id = ${eventTable}.connector_instance_id)`;
  return `EXISTS (
    SELECT 1 FROM people viewer
     WHERE viewer.subject_id = ${binding}
       AND COALESCE(
         ${connectionOwner},
         ${eventTable}.subject_id,
         (SELECT subject_id FROM grants WHERE grant_id = ${eventTable}.grant_id),
         CASE WHEN ${eventTable}.actor_type IN ('subject', 'person') THEN ${eventTable}.actor_id END,
         (SELECT viewer.subject_id WHERE NOT EXISTS (
           SELECT 1 FROM people former_or_current WHERE former_or_current.subject_id <> viewer.subject_id
         ))
       ) = viewer.subject_id
  )`;
}

/** The person reader and the backfill worker both need a real lease in scope. */
export type RunLeaseScope =
  | { readonly subjectId: string }
  | { readonly connectorInstanceId: string | null };

export function runLeaseScopePredicate(
  scope: RunLeaseScope,
  binding: string,
): { predicate: string; value: string | null } {
  if ("subjectId" in scope) {
    return {
      predicate: `EXISTS (
        SELECT 1 FROM connector_instances connection
        WHERE connection.connector_instance_id = lease.connector_instance_id
          AND connection.owner_subject_id = ${binding}
      )`,
      value: scope.subjectId,
    };
  }
  return {
    predicate: `lease.connector_instance_id = ${binding}`,
    value: scope.connectorInstanceId,
  };
}
