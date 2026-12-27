// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the move does with `storage_migration_ledger`, the record of which upgrades of the stored data are done.
 *
 * The rule:
 * 1. A receipt speaks only for the rows it was written beside, so the receipts that the target wrote for its own empty
 *    tables never count for the rows that were moved in.
 * 2. An upgrade that both databases have is carried over when the source says "complete", because the moved rows had it,
 *    and otherwise it is opened again on the target from the beginning, because a cursor of one database means nothing
 *    in the other.
 * 3. An upgrade that only PostgreSQL records, or that PostgreSQL does more thoroughly than SQLite, is always opened
 *    again on the target, where it can be repeated safely.
 * 4. A note about SQLite's own vector table stays behind, because that table is not moved and the target builds its
 *    search index again from the records.
 * 5. An upgrade that the source reports as "blocked", or an id this file does not know, stops the move before anything
 *    is written, because nobody can say what state its rows are in.
 */

import type { PoolClient } from "pg";
import {
  HISTORY_TOKEN_NAMES_MIGRATION_ID,
  LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID,
  OFFSET_SORT_VALUES_MIGRATION_ID,
  RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID,
} from "../../server/postgres-migration-ledger.ts";
import { CONNECTOR_ID_RENAME_MIGRATION_ID } from "../../server/connector-id-rename-migration.ts";
import { GRANT_REQUIRED_FIELDS_MIGRATION_ID } from "../../server/required-fields-upgrade-evidence.ts";

export type LedgerTreatment = "carry" | "run-again" | "stays-behind";

/** Every id that a server version may have written. `test/migrate-storage-treatment.test.ts` finds one that is missing. */
export const LEDGER_TREATMENTS: Readonly<Record<string, LedgerTreatment>> = {
  // Not repeatable once done: a later row without the member is damaged, not old, and a second run would hide that.
  [GRANT_REQUIRED_FIELDS_MIGRATION_ID]: "carry",
  [HISTORY_TOKEN_NAMES_MIGRATION_ID]: "carry",
  [RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID]: "carry",
  retired_collection_source_ids_v1: "carry",
  // SQLite's receipt covers only its large tables; it looks at the others at every start. PostgreSQL's covers them all.
  [CONNECTOR_ID_RENAME_MIGRATION_ID]: "run-again",
  // SQLite does this work at every start and keeps no receipt.
  [LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID]: "run-again",
  [OFFSET_SORT_VALUES_MIGRATION_ID]: "run-again",
  semantic_vec_fallback_cleanup_v1: "stays-behind",
  semantic_vec_local_device_ids_v1: "stays-behind",
};

export interface SourceLedgerRow {
  attempt_count: number | bigint;
  changed_rows: number | bigint;
  completed_at: string | null;
  migration_id: string;
  started_at: string | null;
  status: string;
  updated_at: string;
}

/** Why the source's receipts cannot be moved, one text per receipt; empty when they can. */
export function ledgerRefusals(rows: readonly SourceLedgerRow[]): string[] {
  return rows.flatMap((row) => {
    if (!Object.hasOwn(LEDGER_TREATMENTS, row.migration_id)) {
      return [`${JSON.stringify(row.migration_id)}: unknown upgrade`];
    }
    if (row.status === "blocked") {
      return [`${JSON.stringify(row.migration_id)}: upgrade is blocked`];
    }
    return [];
  });
}

/** Make the target's receipts true for the moved rows. Call it in the transaction that moved them. */
export async function applyLedgerRule(
  client: Pick<PoolClient, "query">,
  rows: readonly SourceLedgerRow[],
  nowIso: string
): Promise<void> {
  const refusals = ledgerRefusals(rows);
  if (refusals.length > 0) {
    throw new Error(`Upgrade records that cannot be moved: ${refusals.join("; ")}.`);
  }
  const source = new Map(rows.map((row) => [row.migration_id, row]));
  for (const [id, treatment] of Object.entries(LEDGER_TREATMENTS)) {
    const row = source.get(id);
    if (treatment === "stays-behind") {
      continue;
    }
    if (treatment === "carry" && row?.status === "complete") {
      // biome-ignore lint/performance/noAwaitInLoops: one connection, one transaction.
      await client.query(
        `INSERT INTO storage_migration_ledger(
           migration_id, status, attempt_count, changed_rows, started_at, updated_at, completed_at)
         VALUES ($1, 'complete', $2, $3, $4, $5, $6)
         ON CONFLICT (migration_id) DO UPDATE
           SET status = 'complete', cursor = NULL, lease_owner = NULL, lease_expires_at = NULL, last_error = NULL,
               attempt_count = EXCLUDED.attempt_count, changed_rows = EXCLUDED.changed_rows,
               started_at = EXCLUDED.started_at, updated_at = EXCLUDED.updated_at, completed_at = EXCLUDED.completed_at`,
        [id, String(row.attempt_count), String(row.changed_rows), row.started_at, row.updated_at, row.completed_at]
      );
      continue;
    }
    // The history upgrade is opened only by a start that finds an older version's tokens: with no receipt on either
    // side there is nothing to open. Every other upgrade opens itself when it finds no receipt.
    if (id === HISTORY_TOKEN_NAMES_MIGRATION_ID && !row) {
      continue;
    }
    await client.query(
      `INSERT INTO storage_migration_ledger(migration_id, status, updated_at) VALUES ($1, 'pending', $2)
       ON CONFLICT (migration_id) DO UPDATE
         SET status = 'pending', cursor = NULL, lease_owner = NULL, lease_expires_at = NULL, last_error = NULL,
             attempt_count = 0, changed_rows = 0, started_at = NULL, completed_at = NULL,
             updated_at = EXCLUDED.updated_at`,
      [id, nowIso]
    );
  }
}
