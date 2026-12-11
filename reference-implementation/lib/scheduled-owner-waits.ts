// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { requirePersonScope, type PersonScope } from "../server/person-scope.ts";
import { historyBackend, historyRows, type HistoryBackend, type HistoryQuery } from "./history-query.ts";

export const SCHEDULED_OWNER_WAIT_EVENT = "run.scheduled_owner_wait_observed";

export async function readScheduledOwnerWaits(scope: PersonScope, connections: readonly string[],
  backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<string[]> {
  const {personId} = requirePersonScope(scope);
  const ids = [...new Set(connections)].slice(0, 100);
  if (!ids.length) return [];
  const rows = await historyRows<{ connection_id: string }>(`WITH latest AS (
     SELECT r.connector_instance_id, r.run_id,
            ROW_NUMBER() OVER (PARTITION BY r.connector_instance_id ORDER BY r.started_at DESC, r.id DESC) AS ordinal
       FROM run_history r JOIN connector_instances c ON c.connector_instance_id = r.connector_instance_id
      WHERE c.owner_subject_id = ? AND r.trigger_kind = 'scheduled'
        AND r.connector_instance_id IN (${ids.map(() => "?").join(",")})
  )
  SELECT l.connector_instance_id AS connection_id FROM latest l
    WHERE l.ordinal <= 3
    GROUP BY l.connector_instance_id
   HAVING COUNT(*) = 3 AND SUM(CASE WHEN l.run_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM spine_events e WHERE e.connector_instance_id = l.connector_instance_id
         AND e.run_id = l.run_id AND e.event_type = ?
   ) THEN 1 ELSE 0 END) = 3
   ORDER BY l.connector_instance_id`, [personId, ...ids, SCHEDULED_OWNER_WAIT_EVENT], backend, query);
  return rows.map(row => row.connection_id);
}
