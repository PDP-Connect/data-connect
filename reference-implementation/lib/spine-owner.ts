// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** SQL for filtering spine events before pagination or hydration. */
export function spineOwnerPredicate(binding: string): string {
  return `EXISTS (
    SELECT 1 FROM people viewer
     WHERE viewer.subject_id = ${binding}
       AND (
         spine_events.connector_instance_id IN (
           SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = viewer.subject_id
         )
         OR (spine_events.connector_instance_id IS NULL AND COALESCE(
           spine_events.subject_id,
           (SELECT subject_id FROM grants WHERE grant_id = spine_events.grant_id),
           CASE WHEN spine_events.actor_type IN ('subject', 'person') THEN spine_events.actor_id END
         ) = viewer.subject_id)
       )
  )`;
}
