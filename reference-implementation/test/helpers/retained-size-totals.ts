// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whole-database retained-size totals for tests, summed from the per-connection rows.
 *
 * The server keeps no whole-install total (that row belonged to nobody in particular, so it was retired).
 * A test that seeds one install and wants "everything" adds up the connection rows itself, through the
 * same read function the server uses for a single connection.
 */

import { listRetainedSizeConnections } from "../../server/retained-size-read-model.ts";

const MEASURES = [
  "current_record_json_bytes",
  "record_history_json_bytes",
  "blob_bytes",
  "record_rejection_payload_bytes",
  "record_count",
  "record_history_count",
  "blob_count",
  "record_rejection_count",
] as const;

export async function retainedTotals() {
  const rows = await listRetainedSizeConnections();
  const totals = Object.fromEntries(
    MEASURES.map((name) => [name, rows.reduce((sum, row) => sum + Number(row[name] ?? 0), 0)])
  ) as Record<(typeof MEASURES)[number], number>;
  return {
    ...totals,
    dirty: rows.some((row) => row.dirty),
    total_retained_bytes: rows.reduce((sum, row) => sum + row.total_retained_bytes, 0),
  };
}
