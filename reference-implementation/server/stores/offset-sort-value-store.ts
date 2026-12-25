// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Finds the streams whose stored sort values still carry a UTC offset, for the repair queue. PostgreSQL only. */

import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import {
  advancePostgresMigrationCursor,
  claimPostgresMigration,
  completePostgresMigration,
  OFFSET_SORT_VALUES_MIGRATION_ID,
  readPostgresMigrationLedgerRow,
} from "../postgres-migration-ledger.ts";
import {
  asPostgresStatementTimeoutError,
  postgresBulkStatementTimeoutMs,
  withPostgresBulkTransaction,
} from "../postgres-storage.ts";
import { WITH_OFFSET_SQL_PATTERN } from "../sort-instant.ts";
import { markRecordDerivedRepairPendingPostgres } from "./record-derived-repair-store.ts";

/** Queue the affected streams of the next connection and move the ledger cursor; false when no connection is left. */
export function queueNextOffsetSortValueRepairs(system: SystemScope): Promise<boolean> {
  requireSystemScope(system);
  return withPostgresBulkTransaction(async (client) => {
    const id = OFFSET_SORT_VALUES_MIGRATION_ID;
    if ((await readPostgresMigrationLedgerRow(client, id))?.status === "complete") return false;
    const nowIso = new Date().toISOString();
    // The claim locks the ledger row, so a second server waits here and then goes on from the new cursor.
    const claim = await claimPostgresMigration(client, id, {
      leaseDurationMs: postgresBulkStatementTimeoutMs(),
      leaseOwner: `pid:${process.pid}`,
      nowIso,
    });
    if (!claim) return false;
    const next = await client.query<{ connector_id: string; connector_instance_id: string }>(
      `SELECT connector_id, connector_instance_id FROM connector_instances
        WHERE $1::text IS NULL OR connector_instance_id > $1 ORDER BY connector_instance_id LIMIT 1`,
      [claim.cursor]
    );
    const [connection] = next.rows;
    if (!connection) {
      await completePostgresMigration(client, id, { nowIso });
      return false;
    }
    await client.query("SAVEPOINT search");
    const search = client.query<{ stream: string }>(
      `SELECT DISTINCT stream FROM records
        WHERE connector_instance_id = $1 AND deleted = FALSE AND cursor_value ~ '${WITH_OFFSET_SQL_PATTERN}'`,
      [connection.connector_instance_id]
    );
    const { rows } = await search.catch(async (error: unknown) => {
      if (!asPostgresStatementTimeoutError(error)) throw error;
      // Too many records to search within the limit. Queue every stream that has a sort field: the repair works in
      // pages and changes only what is wrong. The connections after this one are searched as usual.
      await client.query("ROLLBACK TO SAVEPOINT search");
      return client.query<{ stream: string }>(
        `SELECT stream ->> 'name' AS stream FROM connectors, jsonb_array_elements(manifest -> 'streams') AS stream
          WHERE connector_id = $1 AND stream ->> 'name' <> '' AND stream ->> 'cursor_field' <> ''`,
        [connection.connector_id]
      );
    });
    for (const { stream } of rows) {
      const scope = {
        connectorId: connection.connector_id,
        connectorInstanceId: connection.connector_instance_id,
        stream,
      };
      await markRecordDerivedRepairPendingPostgres(client, scope, nowIso);
    }
    await advancePostgresMigrationCursor(client, id, {
      changedRows: rows.length,
      cursor: connection.connector_instance_id,
      nowIso,
    });
    return true;
  });
}
