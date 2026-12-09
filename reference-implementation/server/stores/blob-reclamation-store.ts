// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exec, execReturningMany, referenceQueries } from "../../lib/db.ts";

const SQLITE_BLOB_DELETE_BATCH_SIZE = 500;

/** SQLite-only reclaim for an exact connection/stream namespace. The caller owns the write transaction. */
export function deleteSqliteBlobBindingsAndOrphans(connectorInstanceId: string, stream?: string): void {
  const scope = stream === undefined ? [connectorInstanceId] : [connectorInstanceId, stream];
  const bindings = stream === undefined
    ? referenceQueries.recordsDeleteDeleteBlobBindingsByInstance
    : referenceQueries.recordsDeleteDeleteBlobBindingsByStream;
  const blobs = stream === undefined
    ? referenceQueries.recordsDeleteDeleteBlobsByInstance
    : referenceQueries.recordsDeleteDeleteBlobsByStream;
  while (true) {
    const unbound = execReturningMany<{ blob_id: string }>(bindings, SQLITE_BLOB_DELETE_BATCH_SIZE, scope);
    const finished = unbound.length < SQLITE_BLOB_DELETE_BATCH_SIZE;
    if (unbound.length > 0) {
      const candidates = JSON.stringify([...new Set(unbound.map((row) => row.blob_id))]);
      exec(referenceQueries.recordsDeleteDeleteUnboundBlobCandidates, [candidates]);
    }
    if (finished) {
      // Preserve the existing cleanup of already-unbound uploads in this scope.
      exec(blobs, scope);
      return;
    }
  }
}
