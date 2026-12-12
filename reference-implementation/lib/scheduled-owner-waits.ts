// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { sqlitePersonConnectionFilter, type PersonScope } from "../server/person-scope.ts";
import { historyBackend, historyRows, type HistoryBackend, type HistoryQuery } from "./history-query.ts";

export const SCHEDULED_OWNER_WAIT_EVENT = "run.scheduled_owner_wait_observed";

export async function readScheduledOwnerWaits(scope: PersonScope, connections: readonly string[],
  backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<string[]> {
  const ids = [...new Set(connections)].slice(0, 100);
  if (!ids.length) return [];
  // historyRows binds `?` on both backends.
  const person = sqlitePersonConnectionFilter(scope, "c.connector_instance_id");
  // Each connection reads only its 3 newest scheduled runs through the run_history
  // (connector_instance_id, COALESCE(completed_at, started_at) DESC, id DESC) index, so the cost
  // follows the number of connections, not the length of their history.
  const rows = await historyRows<{ connection_id: string }>(`SELECT c.connector_instance_id AS connection_id
     FROM connector_instances c
    WHERE ${person.sql} AND c.connector_instance_id IN (${ids.map(() => "?").join(",")})
      AND (SELECT COUNT(*) FROM run_history r
            WHERE r.id IN (SELECT latest.id FROM run_history latest
                            WHERE latest.connector_instance_id = c.connector_instance_id AND latest.trigger_kind = 'scheduled'
                            ORDER BY COALESCE(latest.completed_at, latest.started_at) DESC, latest.id DESC
                            LIMIT 3)
              AND r.run_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM spine_events e WHERE e.connector_instance_id = r.connector_instance_id
                   AND e.run_id = r.run_id AND e.event_type = ?
              )) = 3
    ORDER BY c.connector_instance_id`, [...person.binds, ...ids, SCHEDULED_OWNER_WAIT_EVENT], backend, query);
  return rows.map(row => row.connection_id);
}
