// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records that outlived their connection.
 *
 * `records` has no foreign key to `connector_instances`, so removing a
 * connection can leave its records stored. Explore lists live connections only
 * (see `explore-timeline-substrate.ts`), so those records are on no list. This
 * module is the one place that says they exist and lets the person decide:
 *
 *   - `list`        what is still stored, grouped per service
 *   - `keep`        record "keep them"; the prompt stops, the records stay
 *   - `deleteRecords` erase them, in one transaction
 *
 * A removed connection is a `connector_instance_id` that owns live records and
 * has no `connector_instances` row. The "removed" Explore scope uses the same
 * definition, so the count here is the number Explore's "Look at them" view
 * lists.
 *
 * Who owns a removed connection: `connector_instance_tombstones` keeps the
 * owner of every connection removed through the owner delete path. A
 * connection removed before that table existed has no tombstone; nothing
 * records whose it was. On this single-owner build the signed-in owner is the
 * only possible owner, so such leftovers are offered to the signed-in owner. A
 * build with several people must assign them to a person before it does the
 * same, or the first person to look would see (and could delete) another
 * person's records.
 */

import { exec, referenceQueries, writeTransaction } from "../lib/db.ts";
import { getDb } from "./db.ts";
import { buildExploreTimelineDeps } from "./explore-timeline-substrate.ts";
import {
  isPostgresStorageBackend,
  type PostgresTransactionClient,
  postgresQuery,
  withPostgresTransaction,
} from "./postgres-storage.ts";

/** One service's stored records from connections the person removed. */
export interface RemovedConnectionService {
  readonly connectionCount: number;
  readonly connectionIds: readonly string[];
  readonly connectorId: string;
  /** Display name of the service when it is still registered; null otherwise. */
  readonly displayName: string | null;
  /** True once the person chose "Keep" for every one of these connections. */
  readonly kept: boolean;
  readonly recordCount: number;
}

export interface RemovedConnectionRecords {
  readonly connectionCount: number;
  readonly recordCount: number;
  readonly services: readonly RemovedConnectionService[];
}

export interface RemovedConnectionDeleteResult {
  readonly deletedConnectionCount: number;
  readonly deletedRecordCount: number;
}

/**
 * The record-family purge the connection-delete cascade already uses
 * (`records.ts`). Injected from `server/index.ts` so this module does not import
 * `records.ts` (an import cycle, as in `connector-instance-store.ts`).
 */
export interface RemovedConnectionPurge {
  deleteRecordRowsPostgres: (client: PostgresTransactionClient, connectorInstanceId: string) => Promise<number>;
  deleteRecordRowsSqlite: (connectorInstanceId: string) => number;
  enumerateStreams: (target: {
    connector_id: string;
    connector_instance_id: string;
  }) => Promise<{ streams: readonly string[] }>;
  teardownProjection: (args: {
    connectorId: string;
    connectorInstanceId: string;
    deletedRecordCount: number;
    streams: readonly string[];
  }) => Promise<void>;
}

export interface RemovedConnectionRecordsService {
  deleteRecords: (ownerSubjectId: string, connectorId: string) => Promise<RemovedConnectionDeleteResult>;
  keep: (ownerSubjectId: string, connectorId: string) => Promise<{ keptConnectionCount: number }>;
  list: (ownerSubjectId: string) => Promise<RemovedConnectionRecords>;
}

interface RemovedRow {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly liveRecords: number;
}

const SQLITE_PARAM_CHUNK = 500;

// Tables keyed by connector_instance_id that have no foreign key to
// `connector_instances`. The connection-delete cascade clears the same set
// (`connector-instance-store.ts`), so records that outlived a connection leave
// the same rows behind. Fixed names, not caller input.
const POSTGRES_PER_CONNECTION_TABLES = [
  "manifest_write_violations",
  "connector_summary_evidence",
  "connector_state",
  "grant_connector_state",
  "connector_detail_gaps",
  "scheduler_last_run_times",
  "source_webhook_run_receipts",
  "device_ingest_batch_outcomes",
  "retained_size_connection",
  "retained_size_stream",
  "retained_size_record_family",
  "search_index_dirty",
  "connector_summary_evidence_repair_chunk",
] as const;

function chunk<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    out.push(values.slice(i, i + size));
  }
  return out;
}

/** Distinct ids of connections that own live records but no longer exist. Same definition as Explore's removed scope. */
async function listRemovedConnectionIds(): Promise<string[]> {
  const partitions = await buildExploreTimelineDeps().listPartitions({ removedConnections: true });
  return [...new Set(partitions.map((partition) => partition.connectorId))].sort();
}

async function countLiveRecords(ids: readonly string[]): Promise<RemovedRow[]> {
  if (ids.length === 0) {
    return [];
  }
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ connector_id: string; connector_instance_id: string; live_records: string }>(
      `SELECT connector_instance_id, connector_id, COUNT(*) AS live_records
         FROM records
        WHERE connector_instance_id = ANY($1::text[]) AND deleted = FALSE
        GROUP BY connector_instance_id, connector_id`,
      [ids]
    );
    return result.rows.map((row) => ({
      connectorId: row.connector_id,
      connectorInstanceId: row.connector_instance_id,
      liveRecords: Number(row.live_records),
    }));
  }
  const rows: RemovedRow[] = [];
  for (const part of chunk(ids, SQLITE_PARAM_CHUNK)) {
    const found = getDb()
      .prepare(
        `SELECT connector_instance_id, connector_id, COUNT(*) AS live_records
           FROM records
          WHERE connector_instance_id IN (${part.map(() => "?").join(", ")}) AND deleted = 0
          GROUP BY connector_instance_id, connector_id`
      )
      .all<{ connector_id: string; connector_instance_id: string; live_records: number }>(...part);
    for (const row of found) {
      rows.push({
        connectorId: row.connector_id,
        connectorInstanceId: row.connector_instance_id,
        liveRecords: Number(row.live_records),
      });
    }
  }
  return rows;
}

/** Owner of each removed connection that left a tombstone. A connection with no tombstone is absent from the map. */
async function tombstoneOwners(ids: readonly string[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  if (ids.length === 0) {
    return owners;
  }
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ connector_instance_id: string; owner_subject_id: string }>(
      "SELECT connector_instance_id, owner_subject_id FROM connector_instance_tombstones WHERE connector_instance_id = ANY($1::text[])",
      [ids]
    );
    for (const row of result.rows) {
      owners.set(row.connector_instance_id, row.owner_subject_id);
    }
    return owners;
  }
  for (const part of chunk(ids, SQLITE_PARAM_CHUNK)) {
    const found = getDb()
      .prepare(
        `SELECT connector_instance_id, owner_subject_id FROM connector_instance_tombstones
          WHERE connector_instance_id IN (${part.map(() => "?").join(", ")})`
      )
      .all<{ connector_instance_id: string; owner_subject_id: string }>(...part);
    for (const row of found) {
      owners.set(row.connector_instance_id, row.owner_subject_id);
    }
  }
  return owners;
}

async function keptConnectionIds(ownerSubjectId: string): Promise<Set<string>> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ connector_instance_id: string }>(
      "SELECT connector_instance_id FROM owner_kept_removed_connection_records WHERE owner_subject_id = $1",
      [ownerSubjectId]
    );
    return new Set(result.rows.map((row) => row.connector_instance_id));
  }
  const rows = getDb()
    .prepare("SELECT connector_instance_id FROM owner_kept_removed_connection_records WHERE owner_subject_id = ?")
    .all<{ connector_instance_id: string }>(ownerSubjectId);
  return new Set(rows.map((row) => row.connector_instance_id));
}

/** Removed connections this person may decide about, with live-record counts. */
async function removedRowsFor(ownerSubjectId: string): Promise<RemovedRow[]> {
  const ids = await listRemovedConnectionIds();
  const [rows, owners] = await Promise.all([countLiveRecords(ids), tombstoneOwners(ids)]);
  return rows.filter((row) => {
    const owner = owners.get(row.connectorInstanceId);
    return owner === undefined || owner === ownerSubjectId;
  });
}

function groupByService(
  rows: readonly RemovedRow[],
  kept: ReadonlySet<string>,
  displayNames: ReadonlyMap<string, string | null>
): RemovedConnectionService[] {
  const byService = new Map<string, { ids: Set<string>; records: number }>();
  for (const row of rows) {
    const entry = byService.get(row.connectorId) ?? { ids: new Set<string>(), records: 0 };
    entry.ids.add(row.connectorInstanceId);
    entry.records += row.liveRecords;
    byService.set(row.connectorId, entry);
  }
  return [...byService.entries()]
    .map(([connectorId, { ids, records }]) => ({
      connectionCount: ids.size,
      connectionIds: [...ids].sort(),
      connectorId,
      displayName: displayNames.get(connectorId) ?? null,
      kept: [...ids].every((id) => kept.has(id)),
      recordCount: records,
    }))
    .sort((a, b) => b.recordCount - a.recordCount || a.connectorId.localeCompare(b.connectorId));
}

export function createRemovedConnectionRecordsService(deps: {
  connectorDisplayName: (connectorId: string) => Promise<string | null>;
  purge: RemovedConnectionPurge;
}): RemovedConnectionRecordsService {
  async function displayNamesFor(connectorIds: readonly string[]): Promise<Map<string, string | null>> {
    const names = new Map<string, string | null>();
    await Promise.all(
      connectorIds.map(async (connectorId) => {
        names.set(connectorId, await deps.connectorDisplayName(connectorId).catch(() => null));
      })
    );
    return names;
  }

  async function idsOfService(ownerSubjectId: string, connectorId: string): Promise<string[]> {
    const rows = await removedRowsFor(ownerSubjectId);
    return [...new Set(rows.filter((row) => row.connectorId === connectorId).map((row) => row.connectorInstanceId))];
  }

  return {
    async deleteRecords(ownerSubjectId, connectorId) {
      const ids = await idsOfService(ownerSubjectId, connectorId);
      if (ids.length === 0) {
        return { deletedConnectionCount: 0, deletedRecordCount: 0 };
      }
      const streamsById = new Map<string, readonly string[]>();
      for (const id of ids) {
        const { streams } = await deps.purge.enumerateStreams({ connector_id: connectorId, connector_instance_id: id });
        streamsById.set(id, streams);
      }
      const deletedByConnection = new Map<string, number>();
      if (isPostgresStorageBackend()) {
        await withPostgresTransaction(
          async (client) => {
            // A connection that exists again is not a removed connection. Check inside the transaction, after the
            // lock, so a delete never reaches a live connection's records.
            const live = await client.query("SELECT 1 FROM connector_instances WHERE connector_instance_id = ANY($1::text[])", [ids]);
            if (live.rows.length > 0) {
              throw new Error("A connection with one of these ids exists again; nothing was deleted.");
            }
            for (const id of ids) {
              deletedByConnection.set(id, await deps.purge.deleteRecordRowsPostgres(client, id));
              for (const table of POSTGRES_PER_CONNECTION_TABLES) {
                await client.query(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [id]);
              }
            }
            await client.query(
              "DELETE FROM owner_kept_removed_connection_records WHERE connector_instance_id = ANY($1::text[])",
              [ids]
            );
          },
          { lockConnectorInstanceIds: ids }
        );
      } else {
        writeTransaction(() => {
          for (const id of ids) {
            if (getDb().prepare("SELECT 1 FROM connector_instances WHERE connector_instance_id = ?").get(id)) {
              throw new Error("A connection with one of these ids exists again; nothing was deleted.");
            }
          }
          for (const id of ids) {
            deletedByConnection.set(id, deps.purge.deleteRecordRowsSqlite(id));
            exec(referenceQueries.connectorInstancesDeleteManifestWriteViolationsByConnectorInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteSummaryEvidenceByConnectorInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteConnectorStateByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteGrantConnectorStateByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteDetailGapsByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteSchedulerLastRunTimeByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteSourceWebhookRunReceiptsByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteDeviceIngestBatchOutcomesByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteRetainedSizeConnectionByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteRetainedSizeStreamByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteRetainedSizeRecordFamilyByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteSearchIndexDirtyByInstance, [id]);
            exec(referenceQueries.connectorInstancesDeleteSummaryEvidenceRepairChunkByInstance, [id]);
            getDb().prepare("DELETE FROM owner_kept_removed_connection_records WHERE connector_instance_id = ?").run(id);
          }
        });
      }
      // Post-commit, rebuildable projection teardown, as for a connection delete: a failure here leaves unreachable
      // index rows, it does not mean the committed delete failed.
      for (const id of ids) {
        await deps.purge.teardownProjection({
          connectorId,
          connectorInstanceId: id,
          deletedRecordCount: deletedByConnection.get(id) ?? 0,
          streams: streamsById.get(id) ?? [],
        });
      }
      let deletedRecordCount = 0;
      for (const count of deletedByConnection.values()) {
        deletedRecordCount += count;
      }
      return { deletedConnectionCount: ids.length, deletedRecordCount };
    },

    async keep(ownerSubjectId, connectorId) {
      const ids = await idsOfService(ownerSubjectId, connectorId);
      const decidedAt = new Date().toISOString();
      for (const id of ids) {
        if (isPostgresStorageBackend()) {
          await postgresQuery(
            `INSERT INTO owner_kept_removed_connection_records(owner_subject_id, connector_instance_id, decided_at)
             VALUES($1, $2, $3)
             ON CONFLICT(owner_subject_id, connector_instance_id) DO NOTHING`,
            [ownerSubjectId, id, decidedAt]
          );
        } else {
          getDb()
            .prepare(
              `INSERT INTO owner_kept_removed_connection_records(owner_subject_id, connector_instance_id, decided_at)
               VALUES(?, ?, ?)
               ON CONFLICT(owner_subject_id, connector_instance_id) DO NOTHING`
            )
            .run(ownerSubjectId, id, decidedAt);
        }
      }
      return { keptConnectionCount: ids.length };
    },

    async list(ownerSubjectId) {
      const rows = await removedRowsFor(ownerSubjectId);
      const kept = await keptConnectionIds(ownerSubjectId);
      const displayNames = await displayNamesFor([...new Set(rows.map((row) => row.connectorId))]);
      const services = groupByService(rows, kept, displayNames);
      return {
        connectionCount: new Set(rows.map((row) => row.connectorInstanceId)).size,
        recordCount: rows.reduce((sum, row) => sum + row.liveRecords, 0),
        services,
      };
    },
  };
}
