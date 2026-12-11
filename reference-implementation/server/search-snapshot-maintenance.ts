// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { SNAPSHOT_TTL_MS } from "./search-snapshot-digest.ts";
import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";

export async function pruneExpiredSearchSnapshots(now: string): Promise<void> {
  const cutoff = new Date(Date.parse(now) - SNAPSHOT_TTL_MS).toISOString();
  for (const table of ["lexical_search_snapshots", "semantic_search_snapshots"]) {
    if (isPostgresStorageBackend()) {
      await postgresQuery(`DELETE FROM ${table} WHERE created_at::timestamp < $1::timestamp`, [cutoff]);
    } else {
      getDb().prepare(`DELETE FROM ${table} WHERE datetime(created_at) < datetime(?)`).run(cutoff);
    }
  }
}
