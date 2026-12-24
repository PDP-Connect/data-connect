// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exec, execDynamicSqlAcknowledged, execReturningMany, iterateDynamicSqlAcknowledged, referenceQueries } from "../../lib/db.ts";
import { getDb } from "../db.ts";

const SQLITE_BLOB_DELETE_BATCH_SIZE = 500;

const detachedBlobBindings: unique symbol = Symbol("detached SQLite blob bindings");
type DetachedBlobBindingBatch = {
  readonly [detachedBlobBindings]: true;
  readonly blobIds: readonly string[];
};

/** This exact registry use accepts only the IDs from the same transaction's binding DELETE. */
function reclaimDetachedSqliteBlobs(batch: DetachedBlobBindingBatch): void {
  exec(referenceQueries.recordsDeleteDeleteUnboundBlobCandidates, [JSON.stringify([...new Set(batch.blobIds)])]);
}

/** SQLite-only reclaim for an exact connection/stream namespace. The caller owns the write transaction. */
export function deleteSqliteBlobBindingsAndOrphans(connectorInstanceId: string, stream?: string): void {
  if (!getDb().inTransaction) {
    throw new Error("SQLite blob binding reclamation requires the caller's delete transaction.");
  }
  const scope = stream === undefined ? [connectorInstanceId] : [connectorInstanceId, stream];
  const bindings = stream === undefined
    ? referenceQueries.recordsDeleteDeleteBlobBindingsByInstance
    : referenceQueries.recordsDeleteDeleteBlobBindingsByStream;
  const blobs = stream === undefined
    ? referenceQueries.recordsDeleteDeleteBlobsByInstance
    : referenceQueries.recordsDeleteDeleteBlobsByStream;
  while (true) {
    const detached = execReturningMany<{ blob_id: string }>(bindings, SQLITE_BLOB_DELETE_BATCH_SIZE, scope);
    const finished = detached.length < SQLITE_BLOB_DELETE_BATCH_SIZE;
    if (detached.length > 0) {
      const blobIds = detached.map((row) => row.blob_id);
      // A file the reclaim deletes first leaves the stored-by figure of the connection that holds it, as in
      // PostgreSQL's reclaim. The holder may still be live: it stopped binding the file before this delete.
      const ids = JSON.stringify([...new Set(blobIds)]);
      exec(referenceQueries.recordsDeleteDebitReclaimedBlobsFromHolders, [ids, ids]);
      reclaimDetachedSqliteBlobs({
        [detachedBlobBindings]: true,
        blobIds,
      });
    }
    if (finished) {
      // Preserve the existing cleanup of already-unbound uploads in this scope.
      exec(blobs, scope);
      return;
    }
  }
}

/**
 * SQLite-only reclaim for one record: its bindings go, and each file it bound or stored that nothing else binds. A file
 * another record, stream, connection or person still binds stays. Returns what the record's bindings added up to. The
 * caller owns the write transaction.
 */
export function deleteSqliteRecordBlobBindingsAndOrphans(
  connectorInstanceId: string,
  stream: string,
  recordKey: string
): { bytes: number; count: number } {
  if (!getDb().inTransaction) {
    throw new Error("SQLite blob binding reclamation requires the caller's delete transaction.");
  }
  const scope = [connectorInstanceId, stream, recordKey];
  // REVIEWED-DYNAMIC: constant statements over one record's bindings and the files it stored.
  const [bound] = [
    ...iterateDynamicSqlAcknowledged<{ bytes: number; count: number }>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(b.size_bytes), 0) AS bytes
         FROM blob_bindings AS bb JOIN blobs AS b ON b.blob_id = bb.blob_id
        WHERE bb.connector_instance_id = ? AND bb.stream = ? AND bb.record_key = ?`,
      scope
    ),
  ];
  const candidates = [
    ...iterateDynamicSqlAcknowledged<{ blob_id: string }>(
      `SELECT blob_id FROM blob_bindings WHERE connector_instance_id = ? AND stream = ? AND record_key = ?
       UNION SELECT blob_id FROM blobs WHERE connector_instance_id = ? AND stream = ? AND record_key = ?`,
      [...scope, ...scope]
    ),
  ].map((row) => row.blob_id);
  execDynamicSqlAcknowledged(
    "DELETE FROM blob_bindings WHERE connector_instance_id = ? AND stream = ? AND record_key = ?",
    scope
  );
  for (let at = 0; at < candidates.length; at += SQLITE_BLOB_DELETE_BATCH_SIZE) {
    const blobIds = candidates.slice(at, at + SQLITE_BLOB_DELETE_BATCH_SIZE);
    const ids = JSON.stringify(blobIds);
    exec(referenceQueries.recordsDeleteDebitReclaimedBlobsFromHolders, [ids, ids]);
    reclaimDetachedSqliteBlobs({ [detachedBlobBindings]: true, blobIds });
  }
  return { bytes: Number(bound?.bytes ?? 0), count: Number(bound?.count ?? 0) };
}
