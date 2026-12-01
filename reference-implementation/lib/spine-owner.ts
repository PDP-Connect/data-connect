// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Filter before pagination or hydration. Events without an owner can be
 * attributed to the sole install person only while the install has no
 * history of another person, including people who were removed.
 */
export function spineOwnerPredicate(binding: string): string {
  return `EXISTS (
    SELECT 1 FROM people viewer
     WHERE viewer.subject_id = ${binding}
       AND COALESCE(
         (SELECT owner_subject_id FROM connector_instances
           WHERE connector_instance_id = spine_events.connector_instance_id),
         spine_events.subject_id,
         (SELECT subject_id FROM grants WHERE grant_id = spine_events.grant_id),
         CASE WHEN spine_events.actor_type IN ('subject', 'person') THEN spine_events.actor_id END,
         (SELECT viewer.subject_id WHERE NOT EXISTS (
           SELECT 1 FROM people former_or_current WHERE former_or_current.subject_id <> viewer.subject_id
         ))
       ) = viewer.subject_id
  )`;
}
