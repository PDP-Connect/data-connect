// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import { LIVE_IMPORTED_MANUAL_SET, SUCCESSFUL_IMPORT } from "../manual-import-set-evidence.ts";
import { type PersonScope, requirePersonScope, requireSystemScope, type SystemScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

export const MANUAL_IMPORT_SET_TTL_MS = 24 * 60 * 60 * 1000;

interface ImportSet {
  connection_id: string | null;
  run_id: string | null;
  set_id: string;
}

/** What names a set among one person's sets; the person comes from the scope. */
interface SetIdentity {
  connectorId: string;
  hash: string;
  targetConnectionId?: string | null;
}

export function manualImportSetHash(files: readonly (readonly [string, string])[]): string {
  const pairs = [...files].sort(([a], [b]) => {
    if (a === b) {
      return 0;
    }
    return a < b ? -1 : 1;
  });
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

export function manualImportSetDirectory(baseDir: string, id: string): string {
  return join(baseDir, "_sets", id);
}

function postgresPlaceholders(sql: string): string {
  let parameter = 0;
  return sql.replace(/\?/g, () => {
    parameter += 1;
    return `$${parameter}`;
  });
}

async function rows<T extends object>(sql: string, args: (string | null)[]): Promise<T[]> {
  if (isPostgresStorageBackend()) {
    return (await postgresQuery<T>(postgresPlaceholders(sql), args)).rows;
  }
  // REVIEWED-DYNAMIC: statements and identifiers belong to this store, with all values bound.
  return Array.from(iterateDynamicSqlAcknowledged(sql, args)) as T[];
}

async function change(sql: string, args: (string | null)[]): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    return ((await postgresQuery(postgresPlaceholders(sql), args)).rowCount ?? 0) > 0;
  }
  // REVIEWED-DYNAMIC: statements and identifiers belong to this store, with all values bound.
  return execDynamicSqlAcknowledged(sql, args).changes > 0;
}

/** Whether a source holds any record that was not deleted. */
export async function sourceHasLiveRecords(scope: SystemScope, connectorInstanceId: string): Promise<boolean> {
  requireSystemScope(scope);
  const sql = "SELECT 1 AS live FROM records WHERE connector_instance_id = ? AND NOT deleted LIMIT 1";
  return (await rows(sql, [connectorInstanceId])).length > 0;
}

const RETRYABLE = `(
  (expires_at <= ? AND NOT EXISTS (
    SELECT 1 FROM run_history rh WHERE rh.run_id = manual_import_sets.run_id
       AND rh.connector_instance_id = manual_import_sets.connection_id
  ))
  OR (EXISTS (
    SELECT 1 FROM run_history rh
     WHERE rh.run_id = manual_import_sets.run_id
       AND rh.connector_instance_id = manual_import_sets.connection_id
       AND rh.completed_at IS NOT NULL
  ) AND NOT ${LIVE_IMPORTED_MANUAL_SET})
)`;

type SelectedSetIdentity = SetIdentity & { targetConnectionId: string };

function identityFilter(identity: SelectedSetIdentity) {
  return {
    sql: "connector_id = ? AND set_hash = ? AND COALESCE(connection_id, requested_connection_id) = ?",
    args: [identity.connectorId, identity.hash, identity.targetConnectionId],
  };
}

/** One person's retryable sets: marked released so their files can be removed. */
export async function releaseRetryableImportSets(
  scope: PersonScope,
  identity: SelectedSetIdentity,
  now = new Date().toISOString()
) {
  const { personId } = requirePersonScope(scope);
  const filter = identityFilter(identity);
  await change(
    `UPDATE manual_import_sets SET released = 1 WHERE released = 0 AND ${RETRYABLE} AND owner_subject_id = ? AND ${filter.sql}`,
    [now, personId, ...filter.args]
  );
  return rows<{ set_id: string }>(
    `SELECT set_id FROM manual_import_sets WHERE released = 1 AND cleaned = 0 AND owner_subject_id = ? AND ${filter.sql} LIMIT 100`,
    [personId, ...filter.args]
  );
}

/** Every person's retryable sets: the retention sweep, which no request starts. */
export async function releaseAllRetryableImportSets(scope: SystemScope, now = new Date().toISOString()) {
  requireSystemScope(scope);
  await change(`UPDATE manual_import_sets SET released = 1 WHERE released = 0 AND ${RETRYABLE}`, [now]);
  return rows<{ set_id: string }>(
    "SELECT set_id FROM manual_import_sets WHERE released = 1 AND cleaned = 0 LIMIT 100",
    []
  );
}

/**
 * Releases the sets that were claimed and not yet added to a source, for a server that starts: the one that claimed them
 * is gone. Otherwise the same files stay refused until the claim expires. The retention sweep removes what they left.
 */
export async function releaseUnattachedImportSets(scope: SystemScope): Promise<void> {
  requireSystemScope(scope);
  await change("UPDATE manual_import_sets SET released = 1 WHERE released = 0 AND connection_id IS NULL", []);
}

export async function markManualImportSetCleaned(scope: PersonScope, id: string): Promise<void> {
  const { personId } = requirePersonScope(scope);
  await change("UPDATE manual_import_sets SET cleaned = 1 WHERE set_id = ? AND owner_subject_id = ? AND released = 1", [
    id,
    personId,
  ]);
}

/** The retention sweep marks a set cleaned after it removed the files, whoever the set belongs to. */
export async function markReleasedImportSetCleaned(scope: SystemScope, id: string): Promise<void> {
  requireSystemScope(scope);
  await change("UPDATE manual_import_sets SET cleaned = 1 WHERE set_id = ? AND released = 1", [id]);
}

export async function claimManualImportSet(
  scope: PersonScope,
  identity: SetIdentity,
  now = Date.now()
): Promise<string | null> {
  const { personId } = requirePersonScope(scope);
  const id = `ab_${randomUUID()}`;
  const claimed = await change(
    `INSERT INTO manual_import_sets (set_id, owner_subject_id, connector_id, set_hash, requested_connection_id, expires_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [
      id,
      personId,
      identity.connectorId,
      identity.hash,
      identity.targetConnectionId ?? null,
      new Date(now + MANUAL_IMPORT_SET_TTL_MS).toISOString(),
    ]
  );
  return claimed ? id : null;
}

/** Which of these set ids any person has claimed: the on-disk sweep removes the rest, so it looks at every person's sets. */
export async function findClaimedManualImportSetIds(scope: SystemScope, ids: readonly string[]): Promise<Set<string>> {
  requireSystemScope(scope);
  const values = isPostgresStorageBackend()
    ? "SELECT json_array_elements_text(?::json)"
    : "SELECT value FROM json_each(?)";
  const claimed = await rows<{ set_id: string }>(
    `SELECT set_id FROM manual_import_sets WHERE set_id IN (${values})`, [JSON.stringify(ids)]
  );
  return new Set(claimed.map(({ set_id }) => set_id));
}

export async function findManualImportSet(
  scope: PersonScope,
  identity: SelectedSetIdentity,
  importedOnly = false
): Promise<(ImportSet & { imported: number | boolean }) | null> {
  const { personId } = requirePersonScope(scope);
  const filter = identityFilter(identity);
  const [set] = await rows<ImportSet & { imported: number | boolean }>(
    `SELECT set_id, connection_id, run_id, ${LIVE_IMPORTED_MANUAL_SET} AS imported FROM manual_import_sets
       WHERE owner_subject_id = ? AND ${filter.sql} AND released = 0
       ${importedOnly ? `AND ${LIVE_IMPORTED_MANUAL_SET}` : ""}`,
    [personId, ...filter.args]
  );
  return set ?? null;
}

export function markManualImportSetReady(scope: PersonScope, id: string, connectionId: string): Promise<boolean> {
  const { personId } = requirePersonScope(scope);
  return change(
    "UPDATE manual_import_sets SET connection_id = ? WHERE set_id = ? AND owner_subject_id = ? AND released = 0",
    [connectionId, id, personId]
  );
}

export function releaseManualImportSet(scope: PersonScope, id: string): Promise<boolean> {
  const { personId } = requirePersonScope(scope);
  return change(
    "UPDATE manual_import_sets SET released = 1 WHERE set_id = ? AND owner_subject_id = ? AND run_id IS NULL AND released = 0",
    [id, personId]
  );
}

export async function prepareManualImportRun(
  scope: PersonScope,
  input: {
    connectionId: string;
    setId?: string | undefined;
  }
): Promise<{ runId: string; start: boolean } | null> {
  const { personId } = requirePersonScope(scope);
  const [set, other] = await rows<ImportSet>(
    `SELECT set_id, connection_id, run_id FROM manual_import_sets
       WHERE connection_id = ? AND owner_subject_id = ? AND released = 0
       ${input.setId ? "AND set_id = ?" : "AND run_id IS NULL"}
       LIMIT 2`,
    [input.connectionId, personId, ...(input.setId ? [input.setId] : [])]
  );
  if (other) {
    throw Object.assign(new Error("Start the import from the page where you uploaded its files."), {
      code: "ambiguous_connection",
    });
  }
  if (!set) {
    return null;
  }
  if (set.run_id) {
    return { runId: set.run_id, start: false };
  }
  const runId = `run_${randomUUID()}`;
  const bound = await change(
    "UPDATE manual_import_sets SET run_id = ?, expires_at = ? WHERE set_id = ? AND owner_subject_id = ? AND released = 0 AND run_id IS NULL AND expires_at > ?",
    [
      runId,
      new Date(Date.now() + MANUAL_IMPORT_SET_TTL_MS).toISOString(),
      set.set_id,
      personId,
      new Date().toISOString(),
    ]
  );
  if (bound) {
    return { runId, start: true };
  }
  const [winner] = await rows<ImportSet>(
    "SELECT run_id FROM manual_import_sets WHERE set_id = ? AND owner_subject_id = ? AND released = 0",
    [set.set_id, personId]
  );
  return winner?.run_id ? { runId: winner.run_id, start: false } : null;
}

export async function undoManualImportRun(scope: PersonScope, connectionId: string, runId: string): Promise<void> {
  const { personId } = requirePersonScope(scope);
  await change(
    `UPDATE manual_import_sets SET run_id = NULL WHERE owner_subject_id = ? AND connection_id = ? AND run_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM run_history rh WHERE rh.run_id = manual_import_sets.run_id
           AND rh.connector_instance_id = manual_import_sets.connection_id
       )`,
    [personId, connectionId, runId]
  );
}

export async function getMostRecentlyImportedSet(connectionId: string): Promise<string | null> {
  const [set] = await rows<{ set_id: string }>(
    `SELECT mis.set_id
       FROM manual_import_sets mis
       JOIN run_history rh ON rh.run_id = mis.run_id AND rh.connector_instance_id = mis.connection_id
       JOIN acquisition_batches ab ON ab.batch_id = mis.set_id
      WHERE mis.connection_id = ? AND mis.released = 0
        AND ${SUCCESSFUL_IMPORT}
      ORDER BY rh.completed_at DESC, mis.set_id DESC LIMIT 1`,
    [connectionId]
  );
  return set?.set_id ?? null;
}

/** The set one person bound to a run of their connection. */
export async function getManualImportSetForRunFor(
  scope: PersonScope,
  connectionId: string,
  runId: string,
  { includeReleased = false } = {}
): Promise<string | null> {
  const { personId } = requirePersonScope(scope);
  const [row] = await rows<{ set_id: string }>(
    `SELECT set_id FROM manual_import_sets WHERE owner_subject_id = ? AND connection_id = ? AND run_id = ? ${includeReleased ? "" : "AND released = 0"}`,
    [personId, connectionId, runId]
  );
  return row?.set_id ?? null;
}

export async function getManualImportSetForRun(
  connectionId: string,
  runId: string,
  { includeReleased = false } = {}
): Promise<string | null> {
  const [row] = await rows<{ set_id: string }>(
    `SELECT set_id FROM manual_import_sets WHERE connection_id = ? AND run_id = ? ${includeReleased ? "" : "AND released = 0"}`,
    [connectionId, runId]
  );
  return row?.set_id ?? null;
}
