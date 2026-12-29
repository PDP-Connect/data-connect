// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Postgres-backed retrieval index primitives.
 *
 * These primitives are intentionally narrow. Public search envelope semantics
 * remain in operations/rs-search-*; this module owns only Postgres persistence
 * for index rows.
 *
 * Spec: openspec/changes/add-postgres-runtime-storage/
 */

import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "./owner-auth.ts";
import { semanticScopeByteBounds, SEMANTIC_KEY_CONFLICT_TARGET } from "./postgres-semantic-key-index.ts";
import type { PostgresTransactionClient } from "./postgres-storage.ts";
import {
  asPostgresStatementTimeoutError,
  getPostgresPool,
  isPostgresSemanticInstanceHnswUsable,
  isPostgresSemanticIterativeScanSupported,
  isPostgresSemanticVectorEmbedding,
  postgresBulkQuery,
  postgresQuery,
  SEMANTIC_EXACT_MAX_ROWS_DEFAULT,
  withPostgresTransaction,
} from "./postgres-storage.ts";
import { runPostgresTransaction } from "./postgres-transaction.ts";
import { sumCountRows } from "./search-index-counts.ts";
import { makeDefaultAccountConnectorInstanceId } from "./stores/connector-instance-store.ts";
import { requireSystemScope, type SystemScope } from "./person-scope.ts";
import {
  CUT_DOCUMENT_QUERY,
  postgresSearchDocument,
  postgresWordQuery,
  searchExcerpt,
  withPostgresSearchDocuments,
} from "./search-words.ts";
import { setImmediate as yieldImmediate } from "node:timers/promises";

export { semanticScopeByteBounds } from "./postgres-semantic-key-index.ts";

export const POSTGRES_SEMANTIC_CANDIDATE_WINDOW_SQL = `WITH ann AS MATERIALIZED (
           SELECT connector_id, connector_instance_id, scope_key, record_key,
                  (embedding::vector(384) <=> $3::vector(384))::float8 AS distance
             FROM semantic_search_blob
            WHERE connector_instance_id = $1
              AND vector_dims(embedding) = 384
            ORDER BY embedding::vector(384) <=> $3::vector(384)
            LIMIT $4
         )
         SELECT connector_id, connector_instance_id, scope_key, record_key, distance
           FROM ann
          WHERE scope_key COLLATE "C" = ANY($2::text[])
          ORDER BY distance ASC, connector_id ASC, scope_key ASC, record_key ASC
          LIMIT $5`;

type SearchEnvironment = NodeJS.ProcessEnv;

interface ConnectorStreamScope {
  connectorId: string;
  connectorInstanceId?: string;
  stream: string;
}

interface RecordScope extends ConnectorStreamScope {
  recordKey: string;
}

interface LexicalIndexEntry {
  field: string;
  recordKey: string;
  text: string;
  /** `records.version` the text was read at; the insert re-checks it is still current. */
  version: number;
}

/** An entry with the words of its text (`withPostgresSearchDocuments`), computed before the write transaction opens. */
type LexicalIndexRowEntry = LexicalIndexEntry & { document: string };

interface LexicalTextEntry {
  field: string;
  value: string;
}

interface SemanticIndexEntry {
  connectorId?: string;
  connectorInstanceId?: string;
  recordKey: string;
  scopeKey: string;
  inputIdentity?: string;
  vector?: Iterable<number>;
  /** See search-semantic.ts's `SemanticIndexEntry.version` header — backfill-only. */
  version?: number;
}

interface NormalizedSemanticIndexEntry {
  connectorId: string;
  connectorInstanceId: string;
  recordKey: string;
  scopeKey: string;
  inputIdentity?: string;
  values: number[];
  version?: number;
}

interface SemanticHit {
  connectorId: string;
  connectorInstanceId: string;
  distance: number;
  recordKey: string;
  scopeKey: string;
}

interface EnvironmentOptions {
  env?: SearchEnvironment;
}

export function lexicalTextEntries(fields: Record<string, unknown> | null | undefined): LexicalTextEntry[] {
  if (!fields || typeof fields !== "object") {
    return [];
  }
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== "")
    .map(([field, value]) => ({ field, value: String(value) }));
}

function defaultConnectorInstanceId(connectorId: string): string {
  return makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
}

async function upsertLexicalEntries(
  entries: readonly LexicalTextEntry[],
  index: number,
  scope: Required<RecordScope>,
  client: PostgresTransactionClient
): Promise<void> {
  const entry = entries[index];
  if (!entry) {
    return;
  }
  await client.query(
    `INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, value, document)
       VALUES ($1, $2, $3, $4, $5, $6, $7::tsvector)
       ON CONFLICT (connector_instance_id, stream, record_key, field) DO UPDATE
         SET value = EXCLUDED.value, document = EXCLUDED.document`,
    [
      scope.connectorId,
      scope.connectorInstanceId,
      scope.stream,
      scope.recordKey,
      entry.field,
      entry.value,
      postgresSearchDocument(entry.value),
    ]
  );
  await upsertLexicalEntries(entries, index + 1, scope, client);
}

export function postgresLexicalCandidateLimit({ env = process.env }: EnvironmentOptions = {}): number {
  const parsed = Number.parseInt(env.PDPP_RS_SEARCH_POSTGRES_CANDIDATE_LIMIT || "", 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.min(Math.max(parsed, 100), 10_000);
  }
  return 200;
}

/**
 * Bulk/backfill lexical upsert. Not version-gated: callers are the manifest
 * rebuild/backfill paths, which recompute from the current authoritative
 * `records` row and are not racing a per-record deferred publish. Per-record
 * ingest maintenance must use `postgresLexicalIndexPublishIfCurrent` instead.
 */
export async function postgresLexicalIndexUpsert({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  recordKey,
  fields,
}: RecordScope & { fields: Record<string, unknown> }) {
  const entries = lexicalTextEntries(fields);
  await withPostgresTransaction(async (client) => {
    await client.query(
      "DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
      [connectorInstanceId, stream, recordKey]
    );
    await upsertLexicalEntries(entries, 0, { connectorId, connectorInstanceId, recordKey, stream }, client);
  });
}

export async function postgresLexicalIndexDelete({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  recordKey,
}: RecordScope) {
  await withPostgresTransaction((client) =>
    postgresLexicalIndexDeleteWithClient(client, { connectorInstanceId, recordKey, stream })
  );
}

/**
 * Applies already-computed lexical field values using the CALLER's existing
 * transaction client — no version check, no transaction of its own. The
 * caller (`records.ts`) owns the single version-gated transaction both this
 * and the semantic equivalent write into, so lexical and semantic publish
 * land atomically together against ONE re-read of `records.version`. See
 * harden-connector-instance-write-fence-transaction-native.
 */
export async function postgresLexicalIndexPublishWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId = defaultConnectorInstanceId(connectorId),
    stream,
    recordKey,
    fields,
  }: RecordScope & { fields: Record<string, unknown> }
): Promise<void> {
  const entries = lexicalTextEntries(fields);
  // Re-collecting a record whose indexed text did not change is the common
  // case, not the exception: a connector re-reads its window every run and
  // most rows come back byte-identical. The old body deleted this record's
  // index rows and re-inserted them unconditionally, so every such re-collect
  // burned a dead tuple per field even though the resulting rows were the
  // same. Measured in production 2026-08-30: 195.8M inserts and 192.2M
  // deletes to hold ~8M live rows, ~22.8M inserts/hour against a ~7M-row
  // corpus. The resulting autovacuum load starved the connector-maintenance
  // sweep, which sat at 47 consecutive no-progress passes while a source's
  // record count stayed visibly stale for hours.
  //
  // So read the current rows first and write only what genuinely differs.
  // This is a WRITE-ELISION optimization only — the post-state is identical
  // either way, which is what makes it safe.
  //
  // There is deliberately NO `if (nothingChanged) return` fast path. Field
  // granularity below already reduces an all-identical record to zero
  // statements, so such a branch would be unreachable-by-effect: removing it
  // leaves every test in lexical-index-skip-unchanged-postgres.test.ts green,
  // which is exactly the evidence that it earns nothing.
  //
  // A row keeps its old words when its text did not change; the work that the
  // saved fingerprint asks for (`POSTGRES_WORDS_SUFFIX`) replaces them.
  const current = await client.query<{ field: string; value: string }>(
    "SELECT field, value FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
    [connectorInstanceId, stream, recordKey]
  );
  const currentByField = new Map(current.rows.map((row) => [row.field, row.value]));
  // Touch only what actually differs, at field granularity:
  //
  //   - delete ONLY fields that are genuinely gone;
  //   - upsert ONLY fields whose value differs (or that are new).
  //
  // Both halves matter. Deleting the survivors would recreate the churn this
  // guard exists to remove, and re-upserting an identical value is not free
  // either: `ON CONFLICT ... DO UPDATE` writes a new tuple even when the value
  // is unchanged, so a record that gains one field would otherwise rewrite
  // every other field's row alongside it.
  const nextFields = new Set(entries.map((entry) => entry.field));
  const removedFields = current.rows.map((row) => row.field).filter((field) => !nextFields.has(field));
  if (removedFields.length > 0) {
    await client.query(
      "DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3 AND field = ANY($4)",
      [connectorInstanceId, stream, recordKey, removedFields]
    );
  }
  const changedEntries = entries.filter((entry) => currentByField.get(entry.field) !== entry.value);
  await upsertLexicalEntries(changedEntries, 0, { connectorId, connectorInstanceId, recordKey, stream }, client);
}

/** Postgres client-scoped lexical delete — see `postgresLexicalIndexPublishWithClient`'s header. */
export async function postgresLexicalIndexDeleteWithClient(
  client: PostgresTransactionClient,
  { connectorInstanceId, stream, recordKey }: { connectorInstanceId: string; stream: string; recordKey: string }
): Promise<void> {
  await client.query(
    "DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
    [connectorInstanceId, stream, recordKey]
  );
}

export async function postgresLexicalIndexDeleteByConnectorStream(scope: ConnectorStreamScope) {
  await withPostgresTransaction((client) => postgresLexicalIndexDeleteByConnectorStreamWithClient(client, scope), {
    lockConnectorInstanceId: scope.connectorInstanceId ?? defaultConnectorInstanceId(scope.connectorId),
  });
}

export async function postgresLexicalIndexDeleteByConnectorStreamWithClient(
  client: PostgresTransactionClient,
  { connectorId, connectorInstanceId = defaultConnectorInstanceId(connectorId), stream }: ConnectorStreamScope
): Promise<void> {
  await client.query("DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await client.query("DELETE FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
}

export async function postgresLexicalIndexInsertMany(
  scope: ConnectorStreamScope & { entries: readonly LexicalIndexEntry[] }
) {
  const entries = await withPostgresSearchDocuments(scope.entries);
  return await withPostgresTransaction((client) => postgresLexicalIndexInsertManyWithClient(client, { ...scope, entries }), {
    lockConnectorInstanceId: scope.connectorInstanceId ?? defaultConnectorInstanceId(scope.connectorId),
  });
}

export async function postgresLexicalIndexInsertManyWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId = defaultConnectorInstanceId(connectorId),
    stream,
    entries,
  }: ConnectorStreamScope & { entries: readonly LexicalIndexRowEntry[] }
) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return 0;
  }
  // A missing version would bind NULL, match no record, and still be counted
  // as written below, silently acknowledging a dropped batch.
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.version)) {
      throw new TypeError(
        `lexical index entry for ${stream}/${entry.recordKey}/${entry.field} has no valid records.version`
      );
    }
  }
  // Version-guarded: `entries[].version` is the `records.version` each
  // row's text was read at (a backfill page read, taken before this insert
  // runs — see rebuildLexicalIndexForStream). The JOIN re-checks that
  // version is STILL current and the row is still live at insert time; a
  // row a concurrent delete/newer-write has since superseded is silently
  // skipped rather than resurrected/overwritten. See
  // harden-connector-instance-write-fence-transaction-native.
  //
  // The words are compared too: a row written under an older splitter has the
  // right text and the wrong words.
  //
  // Write-elided: the `IS DISTINCT FROM` guard on the conflict update means a
  // tuple whose indexed columns already match is left physically untouched.
  // Without it, a backfill that re-reads unchanged text rewrites every row and
  // leaves a dead tuple behind for each — the same bloat the semantic upsert in
  // `insertSemanticRows` avoids. `rowCount` is not inspected by any caller
  // (the function reports `entries.length`), so eliding equal writes does not
  // change observable behavior.
  await client.query(
    `INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, value, document)
     SELECT $1, $2, $3, rows.record_key, rows.field, rows.value, rows.document::tsvector
     FROM unnest($4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[])
       AS rows(record_key, field, value, version, document)
     JOIN records r
       ON r.connector_instance_id = $2
      AND r.stream = $3
      AND r.record_key = rows.record_key
      AND r.version = rows.version
      AND r.deleted = FALSE
     ON CONFLICT (connector_instance_id, stream, record_key, field) DO UPDATE
       SET connector_id = EXCLUDED.connector_id,
           value = EXCLUDED.value,
           document = EXCLUDED.document
       WHERE (lexical_search_index.connector_id, lexical_search_index.value, lexical_search_index.document)
             IS DISTINCT FROM (EXCLUDED.connector_id, EXCLUDED.value, EXCLUDED.document)`,
    [
      connectorId,
      connectorInstanceId,
      stream,
      entries.map((entry) => entry.recordKey),
      entries.map((entry) => entry.field),
      entries.map((entry) => entry.text),
      entries.map((entry) => entry.version),
      entries.map((entry) => entry.document),
    ]
  );
  return entries.length;
}

/**
 * Resumable-rebuild prune, one scanned records page at a time. For each
 * (record_key, version) the page just read, deletes index rows whose
 * (record_key, field) the page did NOT produce an entry for (field emptied,
 * non-string, or no longer declared). Guarded on records.version still equal to
 * the version the page was read at, so a row a concurrent write has since
 * superseded is left to that write's own index maintenance. Rows that were
 * produced for the page are never touched, so completed projection survives
 * a later failed batch with the same xmin.
 */
export async function postgresLexicalIndexPrunePageWithClient(
  client: PostgresTransactionClient,
  {
    connectorInstanceId,
    stream,
    pageRecords,
    entries,
  }: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & {
    pageRecords: readonly { recordKey: string; version: number }[];
    entries: readonly LexicalIndexEntry[];
  }
) {
  if (pageRecords.length === 0) {
    return;
  }
  await client.query(
    `DELETE FROM lexical_search_index l
     USING unnest($3::text[], $4::bigint[]) AS p(record_key, version), records r
     WHERE l.connector_instance_id = $1
       AND l.stream = $2
       AND l.record_key = p.record_key
       AND r.connector_instance_id = $1
       AND r.stream = $2
       AND r.record_key = p.record_key
       AND r.version = p.version
       AND NOT EXISTS (
         SELECT 1 FROM unnest($5::text[], $6::text[]) AS e(record_key, field)
         WHERE e.record_key = l.record_key AND e.field = l.field
       )`,
    [
      connectorInstanceId,
      stream,
      pageRecords.map((record) => record.recordKey),
      pageRecords.map((record) => record.version),
      entries.map((entry) => entry.recordKey),
      entries.map((entry) => entry.field),
    ]
  );
}

/**
 * One piece of the orphan sweep: within the key range (`after`, `through`] of the
 * index's primary key (record_key, field), drops rows whose field is no longer
 * declared or whose record is not live. Re-checks liveness in the statement
 * itself, so a record a concurrent writer has brought back keeps its rows.
 * Returns the rows removed.
 */
export async function postgresLexicalIndexSweepRangeWithClient(
  client: PostgresTransactionClient,
  {
    connectorInstanceId,
    stream,
    declaredFields,
    after,
    through,
  }: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & {
    declaredFields: readonly string[];
    after: { field: string; recordKey: string } | null;
    through: { field: string; recordKey: string };
  }
): Promise<number> {
  const result = await client.query(
    `DELETE FROM lexical_search_index l
     WHERE l.connector_instance_id = $1
       AND l.stream = $2
       AND ($4::text IS NULL OR (l.record_key, l.field) > ($4, $5))
       AND (l.record_key, l.field) <= ($6, $7)
       AND (
         l.field <> ALL($3::text[])
         OR NOT EXISTS (
           SELECT 1 FROM records r
           WHERE r.connector_instance_id = $1
             AND r.stream = $2
             AND r.record_key = l.record_key
             AND r.deleted = FALSE
         )
       )`,
    [
      connectorInstanceId,
      stream,
      declaredFields,
      after?.recordKey ?? null,
      after?.field ?? null,
      through.recordKey,
      through.field,
    ]
  );
  return result.rowCount ?? 0;
}

export async function postgresLexicalMetaGetFingerprint({
  connectorInstanceId,
  stream,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>) {
  const result = await postgresQuery(
    "SELECT fields_fingerprint, indexed_through_version::text AS indexed_through_version FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = $2",
    [connectorInstanceId, stream]
  );
  return result.rows[0] || null;
}

export async function postgresLexicalMetaUpsertFingerprint({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  fieldsFingerprint,
  updatedAt,
}: ConnectorStreamScope & { fieldsFingerprint: string; updatedAt: string }) {
  await withPostgresTransaction((client) =>
    postgresLexicalMetaUpsertFingerprintWithClient(client, {
      connectorId,
      connectorInstanceId,
      fieldsFingerprint,
      stream,
      updatedAt,
    })
  );
}

/**
 * Client-scoped variant — see `postgresLexicalIndexPublishWithClient`'s header.
 * Records that the stream participates. An existing fingerprint is kept: it
 * says which fields the saved position was built under, and only a finished
 * pass (`postgresLexicalMetaPublishPassWithClient`) may change it.
 */
export async function postgresLexicalMetaUpsertFingerprintWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId = defaultConnectorInstanceId(connectorId),
    stream,
    fieldsFingerprint,
    updatedAt,
  }: ConnectorStreamScope & { fieldsFingerprint: string; updatedAt: string }
): Promise<void> {
  await client.query(
    `INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at)
     VALUES($1, $2, $3, $4, $5)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
       connector_id = EXCLUDED.connector_id,
       updated_at = EXCLUDED.updated_at`,
    [connectorId, connectorInstanceId, stream, fieldsFingerprint, updatedAt]
  );
}

/**
 * Mark a full pass as unfinished (no position), or publish the field
 * fingerprint and the saved position of a finished one, in one statement.
 */
export async function postgresLexicalMetaPublishPassWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId,
    stream,
    fieldsFingerprint,
    throughVersion,
    updatedAt,
  }: ConnectorStreamScope & {
    connectorInstanceId: string;
    fieldsFingerprint: string;
    throughVersion: number | null;
    updatedAt: string;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at, indexed_through_version)
     VALUES($1, $2, $3, $4, $5, $6)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
       connector_id = EXCLUDED.connector_id,
       fields_fingerprint = EXCLUDED.fields_fingerprint,
       updated_at = EXCLUDED.updated_at,
       indexed_through_version = EXCLUDED.indexed_through_version`,
    [connectorId, connectorInstanceId, stream, fieldsFingerprint, updatedAt, throughVersion]
  );
}

/** Save the position in the same transaction as the page's index write. */
export async function postgresLexicalMetaAdvancePositionWithClient(
  client: PostgresTransactionClient,
  {
    connectorInstanceId,
    stream,
    throughVersion,
  }: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { throughVersion: number }
): Promise<void> {
  await client.query(
    `UPDATE lexical_search_meta
        SET indexed_through_version = $3
      WHERE connector_instance_id = $1 AND stream = $2
        AND (indexed_through_version IS NULL OR indexed_through_version < $3)`,
    [connectorInstanceId, stream, throughVersion]
  );
}

export async function postgresLexicalMetaListStreamsForConnector({
  connectorInstanceId,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId">>) {
  const result = await postgresQuery(
    "SELECT stream FROM lexical_search_meta WHERE connector_instance_id = $1 ORDER BY stream",
    [connectorInstanceId]
  );
  return result.rows;
}

export async function postgresLexicalIndexCountByStream({
  connectorInstanceId,
  stream,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>) {
  const result = await postgresQuery(
    "SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2",
    [connectorInstanceId, stream]
  );
  return Number(result.rows[0]?.n || 0);
}

export async function postgresLexicalRecordsCountNonDeleted({
  connectorInstanceId,
  stream,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>) {
  const result = await postgresQuery(
    "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = $1 AND stream = $2 AND deleted = FALSE",
    [connectorInstanceId, stream]
  );
  return Number(result.rows[0]?.n || 0);
}

export async function postgresLexicalCountIndexableTextValues({
  connectorInstanceId,
  stream,
  declaredFields,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { declaredFields?: readonly string[] }) {
  const fields = declaredFields || [];
  if (fields.length === 0) {
    return 0;
  }
  const result = await postgresQuery(
    `SELECT declared_fields.field_ordinal, declared_fields.field, COUNT(*) AS n
     FROM unnest($3::text[]) WITH ORDINALITY AS declared_fields(field, field_ordinal)
     JOIN records
       ON records.connector_instance_id = $1
      AND records.stream = $2
      AND records.deleted = FALSE
      AND jsonb_typeof(records.record_json -> declared_fields.field) = 'string'
      AND (records.record_json ->> declared_fields.field) <> ''
     GROUP BY declared_fields.field_ordinal, declared_fields.field`,
    [connectorInstanceId, stream, fields]
  );
  return sumCountRows(result.rows);
}

/**
 * Bounded building blocks of the repair-mode content check (search.ts
 * `lexicalCanonicalRowsMatchIndex`). Each is one indexed statement over at most one page
 * of keys: no whole-stream join, hash or sort.
 */
export async function postgresLexicalIndexRowsForKeys({
  connectorInstanceId,
  stream,
  recordKeys,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { recordKeys: readonly string[] }) {
  const result = await postgresQuery<{ field: string; record_key: string; value: string }>(
    `SELECT record_key, field, value FROM lexical_search_index
     WHERE connector_instance_id = $1 AND stream = $2 AND record_key = ANY($3::text[])`,
    [connectorInstanceId, stream, recordKeys]
  );
  return result.rows;
}

/** Keyset page over the index's own primary key (instance, stream, record_key, field). */
export async function postgresLexicalIndexKeysPageAfter({
  connectorInstanceId,
  stream,
  after,
  limit = 500,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & {
  after: { field: string; recordKey: string } | null;
  limit: number;
}) {
  const result = await postgresQuery<{ field: string; record_key: string }>(
    `SELECT record_key, field FROM lexical_search_index
     WHERE connector_instance_id = $1 AND stream = $2
       AND ($3::text IS NULL OR (record_key, field) > ($3, $4))
     ORDER BY record_key, field
     LIMIT $5`,
    [connectorInstanceId, stream, after?.recordKey ?? null, after?.field ?? null, limit]
  );
  return result.rows;
}

export async function postgresLexicalLiveRecordKeys({
  connectorInstanceId,
  stream,
  recordKeys,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { recordKeys: readonly string[] }) {
  const result = await postgresQuery<{ record_key: string }>(
    `SELECT record_key FROM records
     WHERE connector_instance_id = $1 AND stream = $2 AND deleted = FALSE AND record_key = ANY($3::text[])`,
    [connectorInstanceId, stream, recordKeys]
  );
  return new Set(result.rows.map((row) => row.record_key));
}

/** The newest change number of a stream (live or deleted); 0 when it has no records. */
export async function postgresLexicalRecordsMaxVersion({
  connectorInstanceId,
  stream,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>): Promise<number> {
  const result = await postgresQuery<{ max_version: string }>(
    "SELECT COALESCE(MAX(version), 0)::text AS max_version FROM records WHERE connector_instance_id = $1 AND stream = $2",
    [connectorInstanceId, stream]
  );
  return Number(result.rows[0]?.max_version ?? 0);
}

/**
 * One page of records changed after `afterVersion` (tombstones included), in
 * change order, no newer than `maxVersion`. A version is not unique in the
 * schema, so the order and the resume point are `(version, record_key)`:
 * `afterRecordKey` is null to start after the version alone.
 */
export async function postgresLexicalRecordsPageAfterVersion({
  connectorInstanceId,
  stream,
  afterVersion,
  afterRecordKey,
  maxVersion,
  limit,
  background = false,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & {
  afterRecordKey: string | null;
  afterVersion: number;
  /** Reads on the connections for background work, as `postgresSemanticRecordsPage` does. */
  background?: boolean;
  limit: number;
  maxVersion: number;
}) {
  const query = background ? postgresBulkQuery : postgresQuery;
  // `version >= $3` repeats what the next line says: only this form lets the
  // index start at the position and not at the stream's first record.
  const result = await query(
    `SELECT id, record_key, record_json::text AS record_json, version, deleted
     FROM records
     WHERE connector_instance_id = $1
       AND stream = $2
       AND version >= $3
       AND (version > $3 OR ($4::text IS NOT NULL AND version = $3 AND record_key > $4::text))
       AND version <= $5
     ORDER BY version ASC, record_key ASC
     LIMIT $6`,
    [connectorInstanceId, stream, afterVersion, afterRecordKey, maxVersion, limit]
  );
  return result.rows;
}

/**
 * One page in id order. The leading equality keys do not change that order; they
 * make PostgreSQL use the index that starts with them. With `id` alone it walks
 * the primary key past the records of every other connection when this one holds
 * a large share of the table.
 */
export async function postgresLexicalRecordsPageNonDeleted({
  connectorInstanceId,
  stream,
  afterId,
  limit,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { afterId: number; limit: number }) {
  const result = await postgresQuery(
    `SELECT id, record_key, record_json::text AS record_json, version
     FROM records
     WHERE connector_instance_id = $1
       AND stream = $2
       AND deleted = FALSE
       AND id > $3
     ORDER BY connector_instance_id ASC, stream ASC, deleted ASC, id ASC
     LIMIT $4`,
    [connectorInstanceId, stream, afterId, limit]
  );
  return result.rows;
}

/** Why one stream's word index may not hold the whole answer. */
export interface LexicalStreamGap {
  /** Rows may still hold the words of the splitter before this one. */
  oldWords: boolean;
}

/**
 * The streams whose index may not hold every word of every record: it was built
 * under another fingerprint (the rebuild has not finished), a repair or a failed
 * write is still queued, or a searched text has more different words than one
 * document holds. Streams without a gap are absent.
 */
export async function postgresLexicalStreamGaps({
  connectorInstanceId,
  streams,
}: {
  connectorInstanceId: string;
  streams: readonly { fields: readonly string[]; fingerprint: string; stream: string }[];
}): Promise<Map<string, LexicalStreamGap>> {
  const result = await postgresQuery<{ cut: boolean; queued: boolean; rebuilding: boolean; stream: string }>(
    `SELECT s.stream,
            COALESCE(m.fields_fingerprint <> s.fingerprint, FALSE) AS rebuilding,
            COALESCE(d.dirty <> 0 AND d.words_checked_revision IS DISTINCT FROM d.revision AND (d.needs_full_check <> 0 OR d.attempts > 0 OR d.last_error IS NOT NULL), FALSE)
              AS queued,
            EXISTS (
              SELECT 1 FROM lexical_search_index l
               WHERE l.connector_instance_id = $1 AND l.stream = s.stream AND s.fields ? l.field
                 AND l.document @@ $3::tsquery
            ) AS cut
       FROM jsonb_to_recordset($2::jsonb) AS s(stream TEXT, fingerprint TEXT, fields JSONB)
       LEFT JOIN lexical_search_meta m ON m.connector_instance_id = $1 AND m.stream = s.stream
       LEFT JOIN search_index_dirty d ON d.connector_instance_id = $1 AND d.stream = s.stream`,
    [connectorInstanceId, JSON.stringify(streams), CUT_DOCUMENT_QUERY]
  );
  return new Map(
    result.rows
      .filter((row) => row.rebuilding || row.queued || row.cut)
      .map((row) => [row.stream, { oldWords: row.rebuilding }])
  );
}

type LexicalSearchRow = {
  connector_id: string;
  emitted_at: string;
  field: string;
  record_json: string;
  record_key: string;
  score: number;
  snippet_text: string;
  stream: string;
};

/**
 * `rows` are the matches, best first. `windowFilled` says the LIMIT was reached,
 * so there may be more; it counts candidates, some of which `searchExcerpt` can
 * have refused.
 */
export async function postgresLexicalSearch({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  searchableFields,
  q,
  limit = 25,
  recordKeys = null,
  oldWords = false,
}: ConnectorStreamScope & {
  searchableFields?: readonly string[];
  q: string;
  limit?: number;
  recordKeys?: readonly string[] | null;
  /** Also match rows whose words PostgreSQL's own parser made (a rebuild that has not finished). */
  oldWords?: boolean;
}): Promise<{ rows: LexicalSearchRow[]; windowFilled: boolean }> {
  const query = postgresWordQuery(q);
  if (!query || (Array.isArray(recordKeys) && recordKeys.length === 0)) {
    return { rows: [], windowFilled: false };
  }
  const rowLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const params: unknown[] = [connectorInstanceId, stream, query.document, query.rank, rowLimit];
  const param = (value: unknown) => `$${params.push(value)}`;
  const match = oldWords ? `($3::tsquery || plainto_tsquery('simple', ${param(q)}))` : "$3::tsquery";
  const fields = Array.isArray(searchableFields) && searchableFields.length > 0 ? searchableFields : null;
  const fieldClause = fields ? `AND lsi.field = ANY(${param(fields)}::text[])` : "";
  let sql = "";
  if (Array.isArray(recordKeys)) {
    sql = `SELECT lsi.connector_id, lsi.stream, lsi.record_key, lsi.field, lsi.value,
            r.emitted_at,
            r.record_json::text AS record_json,
            ts_rank_cd(lsi.document, $4::tsquery) AS score
     FROM lexical_search_index lsi
     JOIN records r
       ON r.connector_instance_id = lsi.connector_instance_id
      AND r.stream = lsi.stream
      AND r.record_key = lsi.record_key
     WHERE lsi.connector_instance_id = $1
       AND lsi.stream = $2
       ${fieldClause}
       AND lsi.record_key = ANY(${param(recordKeys)}::text[])
       AND lsi.document @@ ${match}
       AND r.deleted = FALSE
     ORDER BY score DESC, lsi.record_key ASC
     LIMIT $5`;
  } else {
    sql = `WITH candidates AS MATERIALIZED (
       SELECT connector_id, stream, record_key, field, value, document
       FROM lexical_search_index lsi
       WHERE lsi.connector_instance_id = $1
         AND lsi.stream = $2
         ${fieldClause}
         AND lsi.document @@ ${match}
       LIMIT ${param(postgresLexicalCandidateLimit())}
     )
     SELECT lsi.connector_id, lsi.stream, lsi.record_key, lsi.field, lsi.value,
            r.emitted_at,
            r.record_json::text AS record_json,
            ts_rank_cd(lsi.document, $4::tsquery) AS score
     FROM candidates lsi
     JOIN records r
       ON r.connector_instance_id = $1
      AND r.stream = lsi.stream
      AND r.record_key = lsi.record_key
     WHERE r.deleted = FALSE
     ORDER BY score DESC, lsi.record_key ASC
     LIMIT $5`;
  }
  const result = await withPostgresTransaction(async (client) => {
    // Parallel FTS plans allocate dynamic shared memory; Docker's default
    // /dev/shm is small enough that broad owner searches can fail with 53100.
    // Keep this scoped to the lexical read transaction rather than mutating
    // global Postgres settings.
    await client.query("SET LOCAL max_parallel_workers_per_gather = 0");
    // For a word that many records hold, PostgreSQL expects the first candidates soon when it reads the table from its
    // start. The rows of one stream lie together, so it can read millions of others first. The word index finds them at
    // once. This makes a table read the last choice; it does not forbid it.
    await client.query("SET LOCAL enable_seqscan = off");
    return client.query<Omit<LexicalSearchRow, "snippet_text"> & { value: string }>(sql, params);
  });
  const rows: LexicalSearchRow[] = [];
  for (const { value, ...row } of result.rows) {
    const snippet = searchExcerpt(value, q);
    if (snippet !== null) {
      rows.push({ ...row, snippet_text: snippet });
    }
    // biome-ignore lint/performance/noAwaitInLoops: a long text takes a while to read; other requests go in between.
    await yieldImmediate();
  }
  return { rows, windowFilled: result.rows.length >= rowLimit };
}

const SEMANTIC_INDEX_WRITER_MARK = "set_config('pdpp.semantic_index_writer', 'on', true)";

/**
 * Says that this transaction is one of the server's own index writers. The
 * triggers on `semantic_search_blob` then keep the saved positions, which any
 * other change of entries clears. A writer that forgets this only costs a full
 * pass; one that says it must keep the entries right for the records.
 */
export async function postgresMarkSemanticIndexWriter(client: PostgresTransactionClient): Promise<void> {
  await client.query(`SELECT ${SEMANTIC_INDEX_WRITER_MARK}`);
}

export const POSTGRES_SEMANTIC_EXACT_DELETE_SQL = `WITH RECURSIVE stream_scopes(scope_key) AS (
  (SELECT scope_key
     FROM semantic_search_blob
    WHERE connector_instance_id = $1
      AND scope_key COLLATE "C" >= $2 AND scope_key COLLATE "C" < $3
    ORDER BY scope_key COLLATE "C" LIMIT 1)
  UNION ALL
  SELECT next_scope.scope_key FROM stream_scopes prior
  CROSS JOIN LATERAL (
    SELECT scope_key FROM semantic_search_blob
     WHERE connector_instance_id = $1
       AND scope_key COLLATE "C" < $3
       AND scope_key COLLATE "C" > prior.scope_key COLLATE "C"
     ORDER BY scope_key COLLATE "C" LIMIT 1
  ) next_scope
)
DELETE FROM semantic_search_blob
 WHERE connector_instance_id = $1
   AND scope_key COLLATE "C" = ANY(ARRAY(SELECT scope_key FROM stream_scopes))
   AND record_key COLLATE "C" = ANY($4::text[])
   AND scope_key COLLATE "C" <> ALL($5::text[])`;

export interface SemanticIndexCandidate {
  scope_key: string;
  record_key: string;
  input_identity: string | null;
  record_json: unknown;
  version: number | null;
  deleted: boolean | number | null;
  vector_exists: boolean | number;
  /** PostgreSQL tuple generation, or SQLite vector rowid. */
  index_version: string;
  /** SQLite vec0 candidates distinguish a sidecar from an unowned physical row. */
  sidecar_exists?: boolean | number;
  /** SQLite-only total-order cursor components for corrupted duplicate physical membership. */
  candidate_source_rank?: number;
  candidate_cursor_rowid?: number;
}

/** An entry to remove, and what must still be true of it and of its record then. */
export type SemanticObsoleteEntry = Pick<
  SemanticIndexCandidate,
  "input_identity" | "record_key" | "scope_key" | "version"
> & { index_version: string | null };

/**
 * Index -> canonical, at most 500 entries followed by indexed record probes.
 * Canonical JSON scope encoding has a bytewise C-collation prefix interval;
 * the matching C-collation index makes this one bounded statement rather than
 * an unbounded next-distinct-scope loop under the instance lock.
 * `withRecords: false` leaves the record columns NULL, for a caller whose
 * answer does not depend on the record.
 */
export async function postgresSemanticIndexCandidatesPage({
  connectorInstanceId,
  stream,
  after,
  limit = 500,
  withRecords = true,
  client,
}: {
  connectorInstanceId: string;
  limit?: number;
  stream: string;
  withRecords?: boolean;
  after: { scope_key: string; record_key: string } | null;
  client?: PostgresTransactionClient;
}): Promise<SemanticIndexCandidate[]> {
  const query = client ? client.query.bind(client) : postgresQuery;
  const [lower, upper] = semanticScopeByteBounds(stream);
  const result = await query(
    `WITH page AS MATERIALIZED (
       SELECT scope_key, record_key, input_identity, xmin::text AS index_version
       FROM semantic_search_blob
       WHERE connector_instance_id = $1
         AND scope_key COLLATE "C" >= $2 AND scope_key COLLATE "C" < $3
         AND ($4::text IS NULL OR (scope_key COLLATE "C", record_key COLLATE "C") > ($4::text, $5::text))
       ORDER BY scope_key COLLATE "C", record_key COLLATE "C" LIMIT $8
     )
     SELECT p.*, r.record_json, r.version, r.deleted, TRUE AS vector_exists
     FROM page p LEFT JOIN LATERAL (
       SELECT record_json, version, deleted FROM records
       WHERE $7::boolean AND connector_instance_id = $1 AND stream = $6 AND record_key = p.record_key LIMIT 1
     ) r ON TRUE
     ORDER BY p.scope_key COLLATE "C", p.record_key COLLATE "C"`,
    [connectorInstanceId, lower, upper, after?.scope_key ?? null, after?.record_key ?? null, stream, withRecords, limit]
  );
  return result.rows as SemanticIndexCandidate[];
}

/**
 * Caller holds the SAME transaction advisory lock as canonical ingest, plus
 * the manifest publication lock. Tuple generation + identity protect against
 * a concurrent index publisher, and canonical version is rechecked in SQL.
 * An absent canonical row is protected from resurrection by the instance lock.
 * `withRecords: false` skips the version recheck for candidates read without
 * their record: they go whatever the record says. A candidate without an
 * `index_version` was found through its record, so record version and identity decide.
 */
export async function postgresSemanticDeleteCandidatesWithClient(
  client: PostgresTransactionClient,
  connectorInstanceId: string,
  stream: string,
  candidates: readonly SemanticObsoleteEntry[],
  withRecords = true
): Promise<void> {
  if (candidates.length === 0) return;
  await postgresMarkSemanticIndexWriter(client);
  await client.query(
    `DELETE FROM semantic_search_blob b
     USING unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[])
       AS c(scope_key, record_key, input_identity, index_version, version)
     WHERE b.connector_instance_id = $1 AND b.scope_key COLLATE "C" = c.scope_key AND b.record_key COLLATE "C" = c.record_key
       AND (c.index_version IS NULL OR b.xmin::text = c.index_version)
       AND b.input_identity IS NOT DISTINCT FROM c.input_identity
       AND (NOT $8::boolean OR (SELECT r.version FROM records r
            WHERE r.connector_instance_id = $1 AND r.stream = $2 AND r.record_key = c.record_key)
           IS NOT DISTINCT FROM c.version)`,
    [
      connectorInstanceId,
      stream,
      candidates.map((c) => c.scope_key),
      candidates.map((c) => c.record_key),
      candidates.map((c) => c.input_identity),
      candidates.map((c) => c.index_version),
      candidates.map((c) => c.version),
      withRecords,
    ]
  );
}

export async function postgresSemanticIndexDelete({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  recordKey,
}: RecordScope) {
  await postgresQuery(
    POSTGRES_SEMANTIC_EXACT_DELETE_SQL,
    [connectorInstanceId, ...semanticScopeByteBounds(stream), [recordKey], []]
  );
}

export async function postgresSemanticIndexDeleteByConnectorStream({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
}: ConnectorStreamScope) {
  await postgresQuery(
    'DELETE FROM semantic_search_blob WHERE connector_instance_id = $1 AND scope_key COLLATE "C" >= $2 AND scope_key COLLATE "C" < $3',
    [connectorInstanceId, ...semanticScopeByteBounds(stream)]
  );
  await postgresQuery("DELETE FROM semantic_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await postgresQuery(
    "DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 AND stream = $2",
    [connectorInstanceId, stream]
  );
}

/**
 * The connections that hold records or index state of this connector's stream.
 * Loose index scan: one probe per connection, not one read per record. The
 * oldest and newest record show the stream's connector ids, as explained at
 * listStartupSearchIndexInstances in stores/search-index-dirty-store.ts.
 */
export async function postgresListSemanticConnectorInstanceIds({
  connectorId,
  stream,
}: Pick<ConnectorStreamScope, "connectorId" | "stream">) {
  const result = await postgresQuery(
    `WITH RECURSIVE held(id) AS (
       SELECT min(connector_instance_id) FROM records
       UNION ALL
       SELECT (SELECT min(r.connector_instance_id) FROM records r WHERE r.connector_instance_id > held.id)
       FROM held WHERE held.id IS NOT NULL
     )
     SELECT connector_instance_id
     FROM (
       SELECT id AS connector_instance_id
       FROM held
       WHERE $1 = (SELECT connector_id FROM records WHERE connector_instance_id = held.id AND stream = $2 ORDER BY version LIMIT 1)
          OR $1 = (SELECT connector_id FROM records WHERE connector_instance_id = held.id AND stream = $2 ORDER BY version DESC LIMIT 1)
          OR CASE WHEN $1 = (SELECT connector_id FROM connector_instances WHERE connector_instance_id = held.id)
                  THEN (SELECT true FROM records WHERE connector_instance_id = held.id AND stream = $2 AND connector_id = $1
                         ORDER BY version LIMIT 1) END
       UNION
       SELECT DISTINCT connector_instance_id
       FROM semantic_search_meta
       WHERE connector_id = $1 AND stream = $2
       UNION
       SELECT DISTINCT connector_instance_id
       FROM semantic_search_backfill_progress
       WHERE connector_id = $1 AND stream = $2
     ) ids
     WHERE connector_instance_id IS NOT NULL
     ORDER BY connector_instance_id`,
    [connectorId, stream]
  );
  return result.rows.map((row) => row.connector_instance_id).filter(Boolean);
}

/** The live records that changed after this version. */
export async function postgresCountSemanticRecords({
  afterVersion,
  connectorInstanceId,
  stream,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { afterVersion: number }) {
  const result = await postgresQuery(
    "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = $1 AND stream = $2 AND deleted = FALSE AND version > $3",
    [connectorInstanceId, stream, afterVersion]
  );
  return Number(result.rows[0]?.n || 0);
}

export async function postgresCountIndexableSemanticValues({
  connectorInstanceId,
  stream,
  declaredFields,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { declaredFields?: readonly string[] }) {
  const fields = declaredFields || [];
  if (fields.length === 0) {
    return 0;
  }
  const result = await postgresQuery(
    `SELECT declared_fields.field_ordinal, declared_fields.field, COUNT(*) AS n
     FROM unnest($3::text[]) WITH ORDINALITY AS declared_fields(field, field_ordinal)
     JOIN records
       ON records.connector_instance_id = $1
      AND records.stream = $2
      AND records.deleted = FALSE
      AND NULLIF(BTRIM(records.record_json ->> declared_fields.field), '') IS NOT NULL
     GROUP BY declared_fields.field_ordinal, declared_fields.field`,
    [connectorInstanceId, stream, fields]
  );
  return sumCountRows(result.rows);
}

export async function postgresCountSemanticIndexByScope({
  connectorId,
  connectorInstanceId,
  scopeKey,
}: Required<Pick<ConnectorStreamScope, "connectorId" | "connectorInstanceId">> & { scopeKey: string }) {
  const result = await postgresQuery(
    `SELECT COUNT(*) AS n
     FROM semantic_search_blob
     WHERE connector_id = $1 AND connector_instance_id = $2 AND scope_key COLLATE "C" = $3`,
    [connectorId, connectorInstanceId, scopeKey]
  );
  return Number(result.rows[0]?.n || 0);
}

/** Exported so the plan test explains this exact statement. */
export const POSTGRES_EXISTING_SEMANTIC_KEYS_SQL = `SELECT scope_key, record_key
     FROM semantic_search_blob
     WHERE connector_id = $1
       AND connector_instance_id = $2
       AND scope_key COLLATE "C" = ANY($3)
       AND record_key COLLATE "C" = ANY($4)`;

/**
 * Existing semantic keys for a BOUNDED set of record keys — one rebuild page.
 *
 * The whole-stream sibling below reads every key a stream has ever indexed.
 * That is O(stream size) held live in one Set, and on 2026-08-27 it killed
 * production: 1,515,064 rows for a single claude-code stream materialized as
 * ~1.5M JSON strings, ~200 MB per pass, heap ceiling reached in ~20 minutes,
 * repeat forever because the read happens at boot.
 *
 * This asks the same question of only the page about to be processed, so peak
 * retention is O(page) — 500 rows — regardless of how large the stream grows.
 * The answer is identical: `buildSemanticIndexEntries` only ever tests keys
 * belonging to rows in its own page, so keys outside it could never be hit.
 */
export async function postgresListExistingSemanticKeysForRecords({
  connectorId,
  connectorInstanceId,
  recordKeys,
  scopeKeys,
}: Omit<Required<ConnectorStreamScope>, "stream"> & {
  recordKeys: readonly string[];
  scopeKeys: readonly string[];
}) {
  if (recordKeys.length === 0 || scopeKeys.length === 0) {
    return new Set<string>();
  }
  // EXACT scope keys, never a prefix match. The primary key is
  // (connector_instance_id, scope_key, record_key), so a `LIKE 'prefix%'` on
  // the MIDDLE column cannot serve as an index condition — Postgres drops it
  // to a filter and index-scans every row belonging to the instance.
  //
  // Measured against the live 1,820,100-row table, single-record lookup:
  //   scope_key LIKE '["messages",%'   -> 5924.509 ms
  //   scope_key = ANY(exact keys)      ->    0.069 ms
  // The backfill issues this once per page at boot for every connector, so the
  // prefix form saturated Postgres and starved concurrent ingest, which
  // surfaced to connectors as `fetch failed`.
  const result = await postgresQuery(
    POSTGRES_EXISTING_SEMANTIC_KEYS_SQL,
    [connectorId, connectorInstanceId, [...scopeKeys], [...recordKeys]]
  );
  return new Set(
    result.rows.map((row) => JSON.stringify([row.scope_key, `${connectorInstanceId}\u0000${row.record_key}`]))
  );
}

export async function postgresListExistingSemanticIdentitiesForRecords({
  connectorId,
  connectorInstanceId,
  recordKeys,
  scopeKeys,
}: {
  connectorId: string;
  connectorInstanceId: string;
  recordKeys: readonly string[];
  scopeKeys: readonly string[];
}): Promise<Map<string, string | null>> {
  if (recordKeys.length === 0 || scopeKeys.length === 0) {
    return new Map();
  }
  const result = await postgresQuery(
    `SELECT scope_key, record_key, input_identity
       FROM semantic_search_blob
      WHERE connector_id = $1
        AND connector_instance_id = $2
        AND scope_key COLLATE "C" = ANY($3)
        AND record_key COLLATE "C" = ANY($4)`,
    [connectorId, connectorInstanceId, [...scopeKeys], [...recordKeys]]
  );
  return new Map(
    result.rows.map((row) => [
      JSON.stringify([row.scope_key, `${connectorInstanceId}\u0000${row.record_key}`]),
      typeof row.input_identity === "string" ? row.input_identity : null,
    ])
  );
}

function normalizedSemanticRow(
  entry: SemanticIndexEntry,
  connectorId: string,
  resolvedConnectorInstanceId: string
): NormalizedSemanticIndexEntry {
  const row: NormalizedSemanticIndexEntry = {
    connectorId: entry.connectorId ?? connectorId,
    connectorInstanceId: resolvedConnectorInstanceId,
    recordKey: entry.recordKey,
    scopeKey: entry.scopeKey,
    values: Array.from(entry.vector || []),
  };
  if (typeof entry.inputIdentity === "string") {
    row.inputIdentity = entry.inputIdentity;
  }
  if (typeof entry.version === "number") {
    row.version = entry.version;
  }
  return row;
}

function dedupeSemanticEntries({
  connectorId,
  connectorInstanceId,
  entries,
}: Required<Pick<ConnectorStreamScope, "connectorId" | "connectorInstanceId">> & {
  entries?: readonly SemanticIndexEntry[];
}): NormalizedSemanticIndexEntry[] {
  const deduped = new Map<string, NormalizedSemanticIndexEntry>();
  for (const entry of entries ?? []) {
    const resolvedConnectorInstanceId = entry.connectorInstanceId ?? connectorInstanceId;
    const key = JSON.stringify([resolvedConnectorInstanceId, entry.scopeKey, entry.recordKey]);
    deduped.set(key, normalizedSemanticRow(entry, connectorId, resolvedConnectorInstanceId));
  }
  return Array.from(deduped.values());
}

function semanticInsertManyRows(
  connectorId: string,
  connectorInstanceId: string,
  entries: readonly SemanticIndexEntry[]
): NormalizedSemanticIndexEntry[] {
  const vectorMode = isPostgresSemanticVectorEmbedding();
  return (
    dedupeSemanticEntries({ connectorId, connectorInstanceId, entries })
      // pgvector rejects empty vectors; an empty embedding could never match a
      // query anyway (the JSONB path scored it at infinite distance).
      .filter((entry) => !vectorMode || entry.values.length > 0)
  );
}

async function insertSemanticRows(
  rows: readonly NormalizedSemanticIndexEntry[],
  query: (sql: string, params: unknown[]) => Promise<unknown>
): Promise<number> {
  if (rows.length === 0) {
    return 0;
  }
  const vectorMode = isPostgresSemanticVectorEmbedding();
  await query(
    // The embedding parameter is text: pg accepts a JSON array literal as both
    // valid JSON and valid pgvector input, but the target type differs between
    // the two storage modes.
    `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding, input_identity)
     SELECT rows.connector_id, rows.connector_instance_id, rows.scope_key, rows.record_key, rows.embedding::${vectorMode ? "vector" : "jsonb"}, rows.input_identity
     FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
       AS rows(connector_id, connector_instance_id, scope_key, record_key, embedding, input_identity)
     ON CONFLICT ${SEMANTIC_KEY_CONFLICT_TARGET} DO UPDATE
       SET embedding = EXCLUDED.embedding, input_identity = EXCLUDED.input_identity
       WHERE semantic_search_blob.embedding IS DISTINCT FROM EXCLUDED.embedding
          OR semantic_search_blob.input_identity IS DISTINCT FROM EXCLUDED.input_identity`,
    [
      rows.map((entry) => entry.connectorId),
      rows.map((entry) => entry.connectorInstanceId),
      rows.map((entry) => entry.scopeKey),
      rows.map((entry) => entry.recordKey),
      rows.map((entry) => JSON.stringify(entry.values)),
      rows.map((entry) => entry.inputIdentity ?? null),
    ]
  );
  return rows.length;
}

/**
 * Bulk semantic insert for the LIVE per-record ingest CAS path only
 * (`applySemanticEntriesWithClient`/`applySemanticEntriesSync` in
 * search-semantic.ts) — that caller already owns a version-gated
 * transaction around this call, so no per-row check happens here. Backfill
 * (`indexChangedSemanticRecords`) MUST use `postgresSemanticIndexInsertManyGuarded`
 * instead, since it has no such enclosing transaction of its own and reads
 * each row on its own schedule, well before this insert runs.
 */
export function postgresSemanticIndexInsertMany({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  entries,
}: Required<Pick<ConnectorStreamScope, "connectorId">> & {
  connectorInstanceId?: string;
  entries: readonly SemanticIndexEntry[];
}) {
  const rows = semanticInsertManyRows(connectorId, connectorInstanceId, entries);
  return insertSemanticRows(rows, (sql, params) => postgresQuery(sql, params as unknown[]));
}

/**
 * Version-guarded semantic insert for the BACKFILL path
 * (`indexChangedSemanticRecords`). Every `entries[]` row MUST carry the
 * `records.version` its source text was read at (a backfill page read,
 * taken well before this insert runs, with embedding computed in between —
 * unlocked). Re-checks that version is STILL current and the row still
 * live, atomically within this one INSERT statement's own snapshot,
 * immediately before writing — a row a concurrent delete/newer-write has
 * since superseded is silently skipped, never resurrected/overwritten.
 * See harden-connector-instance-write-fence-transaction-native.
 *
 * Production backfill supplies its BULK-lane page transaction, which holds
 * the instance advisory lock and manifest fence across publication. Direct
 * callers without a client retain the one-statement `postgresBulkQuery`
 * fallback and its canonical-version predicate; that fallback alone is not
 * a cross-process publication fence.
 */
export async function postgresSemanticIndexInsertManyGuarded({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  entries,
  client,
}: Required<Pick<ConnectorStreamScope, "connectorId" | "stream">> & {
  connectorInstanceId?: string;
  client?: PostgresTransactionClient;
  entries: readonly SemanticIndexEntry[];
}): Promise<number> {
  const rows = semanticInsertManyRows(connectorId, connectorInstanceId, entries).filter(
    (row): row is NormalizedSemanticIndexEntry & { version: number } => typeof row.version === "number"
  );
  if (rows.length === 0) {
    return 0;
  }
  const vectorMode = isPostgresSemanticVectorEmbedding();
  if (client) await postgresMarkSemanticIndexWriter(client);
  const query = client ? client.query.bind(client) : postgresBulkQuery;
  await query(
    `INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding, input_identity)
     SELECT rows.connector_id, rows.connector_instance_id, rows.scope_key, rows.record_key, rows.embedding::${vectorMode ? "vector" : "jsonb"}, rows.input_identity
     FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[])
       AS rows(connector_id, connector_instance_id, scope_key, record_key, embedding, input_identity, version)
     JOIN records r
       ON r.connector_instance_id = $8
      AND r.stream = $9
      AND r.record_key = rows.record_key
      AND r.version = rows.version
      AND r.deleted = FALSE
     ON CONFLICT ${SEMANTIC_KEY_CONFLICT_TARGET} DO UPDATE
       SET embedding = EXCLUDED.embedding, input_identity = EXCLUDED.input_identity
       WHERE semantic_search_blob.input_identity IS DISTINCT FROM EXCLUDED.input_identity`,
    [
      rows.map((entry) => entry.connectorId),
      rows.map((entry) => entry.connectorInstanceId),
      rows.map((entry) => entry.scopeKey),
      rows.map((entry) => entry.recordKey),
      rows.map((entry) => JSON.stringify(entry.values)),
      rows.map((entry) => entry.inputIdentity ?? null),
      rows.map((entry) => entry.version),
      connectorInstanceId,
      stream,
    ]
  );
  return rows.length;
}

export async function postgresSemanticIndexUpsertMany({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  recordKey,
  entries,
}: RecordScope & { entries: readonly SemanticIndexEntry[] }) {
  return withPostgresTransaction(
    async (client) => {
      await postgresSemanticIndexPublishWithClient(client, {
        connectorId,
        connectorInstanceId,
        recordKey,
        stream,
        entries,
      });
      return entries.length;
    },
    { lockConnectorInstanceId: connectorInstanceId }
  );
}

/**
 * Applies already-computed semantic entries using the CALLER's existing
 * transaction client — no version check, no transaction of its own. See
 * `postgresLexicalIndexPublishWithClient`'s header: the caller owns the
 * single version-gated transaction both this and the lexical equivalent
 * write into, so the two index families publish atomically together.
 */
export async function postgresSemanticIndexPublishWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId = defaultConnectorInstanceId(connectorId),
    stream,
    recordKey,
    entries,
    expectedScopeKeys,
    retained = [],
  }: RecordScope & {
    entries: readonly SemanticIndexEntry[];
    expectedScopeKeys?: readonly string[];
    retained?: readonly { scopeKey: string; inputIdentity: string }[];
  }
): Promise<void> {
  const rows = semanticInsertManyRows(connectorId, connectorInstanceId, entries);
  await postgresMarkSemanticIndexWriter(client);
  for (const entry of retained) {
    const current = await client.query(
      'SELECT 1 FROM semantic_search_blob WHERE connector_instance_id = $1 AND scope_key COLLATE "C" = $2 AND record_key COLLATE "C" = $3 AND input_identity = $4',
      [connectorInstanceId, entry.scopeKey, recordKey, entry.inputIdentity]
    );
    if (!current.rowCount) throw new Error("semantic retained input changed before publication");
  }
  await client.query(
    POSTGRES_SEMANTIC_EXACT_DELETE_SQL,
    [
      connectorInstanceId,
      ...semanticScopeByteBounds(stream),
      [recordKey],
      expectedScopeKeys ?? [...rows.map((row) => row.scopeKey), ...retained.map((row) => row.scopeKey)],
    ]
  );
  await insertSemanticRows(rows, (sql, params) => client.query(sql, params as unknown[]));
}

/** `postgresSemanticIndexPublishWithClient` for several records that keep no stored vector. */
export async function postgresSemanticIndexPublishGroupWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId,
    records,
    stream,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    records: readonly { entries: readonly SemanticIndexEntry[]; recordKey: string }[];
    stream: string;
  }
): Promise<void> {
  await postgresMarkSemanticIndexWriter(client);
  // One delete for each different set of fields that the records have now.
  const keysByScopes = new Map<string, string[]>();
  for (const { entries, recordKey } of records) {
    const scopes = JSON.stringify([...new Set(entries.map((entry) => entry.scopeKey))].sort());
    keysByScopes.set(scopes, [...(keysByScopes.get(scopes) ?? []), recordKey]);
  }
  for (const [scopes, recordKeys] of keysByScopes) {
    // biome-ignore lint/performance/noAwaitInLoops: one transaction client runs one statement at a time.
    await client.query(POSTGRES_SEMANTIC_EXACT_DELETE_SQL, [
      connectorInstanceId,
      ...semanticScopeByteBounds(stream),
      recordKeys,
      JSON.parse(scopes),
    ]);
  }
  const rows = semanticInsertManyRows(
    connectorId,
    connectorInstanceId,
    records.flatMap((record) => [...record.entries])
  );
  for (let start = 0; start < rows.length; start += SEMANTIC_GROUP_ROWS) {
    // biome-ignore lint/performance/noAwaitInLoops: one transaction client runs one statement at a time.
    await insertSemanticRows(rows.slice(start, start + SEMANTIC_GROUP_ROWS), (sql, params) =>
      client.query(sql, params as unknown[])
    );
  }
}

/** The most vectors in one insert, as for one record (`SEMANTIC_FIELD_BATCH` in search-semantic.ts). */
const SEMANTIC_GROUP_ROWS = 500;

/**
 * Caller owns the connector-instance and manifest publication transaction fences.
 * The exact current tombstones from the locked read feed both derived deletes.
 */
export async function postgresDeleteCurrentDerivedRows(
  system: SystemScope,
  client: PostgresTransactionClient,
  connectorInstanceId: string,
  stream: string,
  candidates: readonly { recordKey: string; version: number }[]
): Promise<void> {
  requireSystemScope(system);
  if (!candidates.length) return;
  // Each row that is read also marks the index writer (see postgresMarkSemanticIndexWriter): no extra round trip.
  const current = await client.query<{ record_key: string }>(
    `SELECT r.record_key, ${SEMANTIC_INDEX_WRITER_MARK} FROM records r
       JOIN unnest($3::text[], $4::bigint[]) AS planned(record_key, version)
         ON planned.record_key = r.record_key AND planned.version = r.version
      WHERE r.connector_instance_id = $1 AND r.stream = $2 AND r.deleted = TRUE
      ORDER BY r.record_key
      FOR UPDATE OF r`,
    [connectorInstanceId, stream, candidates.map(row => row.recordKey), candidates.map(row => row.version)]
  );
  const keys = current.rows.map(row => row.record_key);
  if (!keys.length) return;
  await client.query(
    "DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2 AND record_key = ANY($3::text[])",
    [connectorInstanceId, stream, keys]
  );
  await client.query(
    POSTGRES_SEMANTIC_EXACT_DELETE_SQL,
    [connectorInstanceId, ...semanticScopeByteBounds(stream), keys, []]
  );
}

/** Postgres client-scoped semantic delete — see `postgresSemanticIndexPublishWithClient`'s header. */
export async function postgresSemanticIndexDeleteWithClient(
  client: PostgresTransactionClient,
  { connectorInstanceId, stream, recordKey }: { connectorInstanceId: string; stream: string; recordKey: string }
): Promise<void> {
  await postgresMarkSemanticIndexWriter(client);
  await client.query(
    POSTGRES_SEMANTIC_EXACT_DELETE_SQL,
    [connectorInstanceId, ...semanticScopeByteBounds(stream), [recordKey], []]
  );
}

/**
 * The semantic backfill's coverage scan: one keyset page of `records`.
 *
 * Runs on the BULK lane. This statement is the one live `pg_stat_activity`
 * sampling caught at 27.4s during the 2026-08-21 incident — it is background
 * work, and it was competing for the same connections as the owner's page
 * loads while doing it. Its COST is addressed by
 * `idx_pg_records_instance_stream_id` (this exact keyset shape); the bulk
 * lane and bounded statement here are the backstop, so a page that goes
 * pathological anyway is cancelled by Postgres instead of holding a
 * connection open indefinitely.
 *
 * Already chunked by construction: the caller (`indexChangedSemanticRecords`)
 * pages 500 rows at a time and each page is its own statement, so no
 * transaction spans pages and the keyset cursor only advances past a page
 * that committed.
 *
 * See `postgresLexicalRecordsPageNonDeleted` for the ORDER BY.
 */
export async function postgresSemanticRecordsPage({
  connectorInstanceId,
  stream,
  lastId,
  limit,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">> & { lastId: number; limit: number }) {
  const result = await postgresBulkQuery(
    `SELECT id, record_key, record_json, version
     FROM records
     WHERE connector_instance_id = $1
       AND stream = $2
       AND deleted = FALSE
       AND id > $3
     ORDER BY connector_instance_id ASC, stream ASC, deleted ASC, id ASC
     LIMIT $4`,
    [connectorInstanceId, stream, lastId, limit]
  );
  return result.rows;
}

/**
 * The finished mark with its position, and in `asked_check_revision` the queue
 * revision that asks for a full check, if one does. With a `client` the row stays
 * locked, so that no other change of entries can clear the position meanwhile.
 */
export async function postgresGetSemanticMeta(
  { connectorInstanceId, stream }: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>,
  client?: PostgresTransactionClient
) {
  const query = client ? client.query.bind(client) : postgresQuery;
  const result = await query(
    `SELECT m.fields_fingerprint, m.model_id, m.dimensions, m.distance_metric,
            m.indexed_identity, m.indexed_through_version, m.full_check_revision,
            (SELECT d.revision - d.marks_since_full_check FROM search_index_dirty d
              WHERE d.connector_instance_id = m.connector_instance_id AND d.stream = m.stream
                AND d.needs_full_check <> 0) AS asked_check_revision
     FROM semantic_search_meta m
     WHERE m.connector_instance_id = $1 AND m.stream = $2 ${client ? "FOR UPDATE OF m" : ""}`,
    [connectorInstanceId, stream]
  );
  return result.rows[0] || null;
}

export async function postgresUpsertSemanticMeta({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  fieldsFingerprint,
  modelId,
  dimensions,
  distanceMetric,
}: ConnectorStreamScope & { dimensions: number; distanceMetric: string; fieldsFingerprint: string; modelId: string }) {
  await postgresQuery(
    `INSERT INTO semantic_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (connector_instance_id, stream) DO UPDATE
       SET connector_id = EXCLUDED.connector_id,
           fields_fingerprint = EXCLUDED.fields_fingerprint,
           model_id = EXCLUDED.model_id,
           dimensions = EXCLUDED.dimensions,
           distance_metric = EXCLUDED.distance_metric,
           verified_through_version = NULL,
           verified_dirty_revision = NULL,
           updated_at = EXCLUDED.updated_at`,
    [
      connectorInstanceId,
      connectorId,
      stream,
      fieldsFingerprint,
      modelId,
      dimensions,
      distanceMetric,
      new Date().toISOString(),
    ]
  );
}

/** The saved position of a pass, as both semantic tables hold it. */
export interface SemanticSavedPosition {
  fullCheckRevision: number;
  indexedIdentity: string;
  indexedThroughVersion: number;
}

/**
 * Client-scoped variant — see `postgresLexicalIndexPublishWithClient`'s header.
 * A save says here for which fields and model it made entries, and leaves the
 * position alone: that one has its own identity, so it is not taken for a new one.
 */
export async function postgresUpsertSemanticMetaWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId = defaultConnectorInstanceId(connectorId),
    stream,
    fieldsFingerprint,
    modelId,
    dimensions,
    distanceMetric,
    position = null,
  }: ConnectorStreamScope & {
    dimensions: number;
    distanceMetric: string;
    fieldsFingerprint: string;
    modelId: string;
    position?: SemanticSavedPosition | null;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO semantic_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at,
       indexed_identity, indexed_through_version, full_check_revision)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (connector_instance_id, stream) DO UPDATE
       SET connector_id = EXCLUDED.connector_id,
           fields_fingerprint = EXCLUDED.fields_fingerprint,
           model_id = EXCLUDED.model_id,
           dimensions = EXCLUDED.dimensions,
           distance_metric = EXCLUDED.distance_metric,
           updated_at = EXCLUDED.updated_at,
           indexed_identity = COALESCE(EXCLUDED.indexed_identity, semantic_search_meta.indexed_identity),
           indexed_through_version = COALESCE(EXCLUDED.indexed_through_version, semantic_search_meta.indexed_through_version),
           full_check_revision = COALESCE(EXCLUDED.full_check_revision, semantic_search_meta.full_check_revision)`,
    [
      connectorInstanceId,
      connectorId,
      stream,
      fieldsFingerprint,
      modelId,
      dimensions,
      distanceMetric,
      new Date().toISOString(),
      position?.indexedIdentity ?? null,
      position?.indexedThroughVersion ?? null,
      position?.fullCheckRevision ?? null,
    ]
  );
}

export async function postgresDeleteSemanticMeta({
  connectorInstanceId,
  stream,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>) {
  await postgresQuery("DELETE FROM semantic_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
}

/** The row of an unfinished full pass: see `postgresGetSemanticMeta`. */
export async function postgresGetSemanticProgress(
  { connectorInstanceId, stream }: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>,
  client?: PostgresTransactionClient
) {
  const query = client ? client.query.bind(client) : postgresQuery;
  const result = await query(
    `SELECT p.fields_fingerprint, p.model_id, p.dimensions, p.distance_metric,
            p.indexed_identity, p.indexed_through_version, p.cursor_key, p.full_check_revision,
            (SELECT d.revision - d.marks_since_full_check FROM search_index_dirty d
              WHERE d.connector_instance_id = p.connector_instance_id AND d.stream = p.stream
                AND d.needs_full_check <> 0) AS asked_check_revision
     FROM semantic_search_backfill_progress p
     WHERE p.connector_instance_id = $1 AND p.stream = $2 ${client ? "FOR UPDATE OF p" : ""}`,
    [connectorInstanceId, stream]
  );
  return result.rows[0] || null;
}

/**
 * Saves where a full pass stands. Without a `fullCheckRevision` the pass starts:
 * it then answers the full check that is asked for at this moment (-1: none is).
 * A check asked for later has another revision, so it is still owed.
 */
export async function postgresUpsertSemanticProgress(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId,
    stream,
    fieldsFingerprint,
    modelId,
    dimensions,
    distanceMetric,
    cursorKey,
    position,
  }: Required<ConnectorStreamScope> & {
    cursorKey: string | null;
    dimensions: number;
    distanceMetric: string;
    fieldsFingerprint: string;
    modelId: string;
    position: Omit<SemanticSavedPosition, "fullCheckRevision"> & { fullCheckRevision: number | null };
  }
) {
  await client.query(
    `INSERT INTO semantic_search_backfill_progress(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at,
       indexed_identity, indexed_through_version, cursor_key, full_check_revision)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
       COALESCE($12::bigint, (SELECT d.revision - d.marks_since_full_check FROM search_index_dirty d
         WHERE d.connector_instance_id = $1 AND d.stream = $3 AND d.needs_full_check <> 0), -1))
     ON CONFLICT (connector_instance_id, stream) DO UPDATE
       SET connector_id = EXCLUDED.connector_id,
           fields_fingerprint = EXCLUDED.fields_fingerprint,
           model_id = EXCLUDED.model_id,
           dimensions = EXCLUDED.dimensions,
           distance_metric = EXCLUDED.distance_metric,
           updated_at = EXCLUDED.updated_at,
           indexed_identity = EXCLUDED.indexed_identity,
           indexed_through_version = EXCLUDED.indexed_through_version,
           cursor_key = EXCLUDED.cursor_key,
           full_check_revision = EXCLUDED.full_check_revision`,
    [
      connectorInstanceId,
      connectorId,
      stream,
      fieldsFingerprint,
      modelId,
      dimensions,
      distanceMetric,
      new Date().toISOString(),
      position.indexedIdentity,
      position.indexedThroughVersion,
      cursorKey,
      position.fullCheckRevision,
    ]
  );
}

export async function postgresDeleteSemanticProgress(
  client: PostgresTransactionClient,
  { connectorInstanceId, stream }: Required<Pick<ConnectorStreamScope, "connectorInstanceId" | "stream">>
) {
  await client.query("DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
}

/**
 * A full pass that has not ended, for an index that is not usable yet. The full
 * pass that only checks a finished index again does not count.
 */
export async function postgresAnySemanticProgressRow() {
  const result = await postgresQuery(
    `SELECT 1 AS n FROM semantic_search_backfill_progress p
      WHERE NOT EXISTS (SELECT 1 FROM semantic_search_meta m
        WHERE m.connector_instance_id = p.connector_instance_id AND m.stream = p.stream
          AND m.indexed_identity = p.indexed_identity)
      LIMIT 1`,
    []
  );
  return result.rows[0] || null;
}

export async function postgresLatestSemanticProgressUpdate(): Promise<string | null> {
  const result = await postgresQuery<{ updated_at: string | null }>(
    "SELECT MAX(updated_at) AS updated_at FROM semantic_search_backfill_progress",
    []
  );
  return result.rows[0]?.updated_at ?? null;
}

export async function postgresListAllSemanticMetaIdentities() {
  const result = await postgresQuery("SELECT model_id, dimensions, distance_metric FROM semantic_search_meta", []);
  return result.rows;
}

export async function postgresListSemanticStreamsForConnector({
  connectorId,
}: Pick<ConnectorStreamScope, "connectorId">) {
  const result = await postgresQuery(
    `SELECT stream
     FROM (
       SELECT DISTINCT stream FROM semantic_search_meta WHERE connector_id = $1
       UNION
       SELECT DISTINCT stream FROM semantic_search_backfill_progress WHERE connector_id = $1
     ) streams
     ORDER BY stream`,
    [connectorId]
  );
  return result.rows.map((row) => row.stream).filter(Boolean);
}

function cosineDistance(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  const len = Math.min(a.length, b.length);
  for (let index = 0; index < len; index += 1) {
    const av = Number(a[index]) || 0;
    const bv = Number(b[index]) || 0;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }
  if (magA === 0 || magB === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return 1 - dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function compareSemanticHits(a: SemanticHit, b: SemanticHit): number {
  return (
    a.distance - b.distance ||
    a.connectorId.localeCompare(b.connectorId) ||
    a.scopeKey.localeCompare(b.scopeKey) ||
    a.recordKey.localeCompare(b.recordKey)
  );
}

function postgresSemanticCandidateLimit(limit: number, { env = process.env }: EnvironmentOptions = {}): number {
  const parsed = Number.parseInt(env.PDPP_RS_SEARCH_POSTGRES_SEMANTIC_CANDIDATE_LIMIT || "", 10);
  const configured = Number.isInteger(parsed) && parsed > 0 ? parsed : 200;
  const requested = Math.max(Number(limit) || 200, 1);
  return Math.min(Math.max(configured, requested), 10_000);
}

function postgresSemanticExactMaxRows({ env = process.env }: EnvironmentOptions = {}): number {
  const parsed = Number.parseInt(env.PDPP_RS_SEARCH_POSTGRES_SEMANTIC_EXACT_MAX_ROWS || "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 100_000) : SEMANTIC_EXACT_MAX_ROWS_DEFAULT;
}

/** When the index gives too few, every entry is compared up to this size: about 80 ms for 170,000. */
const POSTGRES_SEMANTIC_SHORT_WINDOW_EXACT_MAX_ROWS = 200_000;

/**
 * The nearest entries of the requested scopes, by comparing each one. Through an HNSW index PostgreSQL
 * can miss entries, and it takes that index whenever it may order by the distance directly. `OFFSET 0`
 * makes it compute every distance first.
 */
export function postgresSemanticScopedSql({
  dims,
  mayUseIndex = false,
  recordClause = "",
}: {
  dims: number;
  mayUseIndex?: boolean;
  recordClause?: string;
}): string {
  return `SELECT * FROM (
         SELECT connector_id, connector_instance_id, scope_key, record_key,
                (embedding::vector(${dims}) <=> $3::vector(${dims}))::float8 AS distance
           FROM semantic_search_blob
          WHERE connector_instance_id = $1
            AND scope_key COLLATE "C" = ANY($2::text[])
            AND vector_dims(embedding) = ${dims}
            ${recordClause}
          ${mayUseIndex ? "" : "OFFSET 0"}
       ) AS entry
       ORDER BY distance
       LIMIT $4`;
}

function semanticStreamsFromScopeKeys(scopeKeys: readonly string[] | null | undefined): string[] {
  const streams = new Set<string>();
  for (const scopeKey of scopeKeys ?? []) {
    try {
      const parsed = JSON.parse(scopeKey);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) {
        streams.add(parsed[0]);
      }
    } catch {
      // Malformed legacy scope keys are ignored: they cannot name a stream.
    }
  }
  return [...streams].sort();
}

async function postgresSemanticRetainedRowEstimate({
  connectorInstanceId,
  scopeKeys,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId">> & { scopeKeys: readonly string[] }) {
  const streams = semanticStreamsFromScopeKeys(scopeKeys);
  if (streams.length === 0) {
    return null;
  }
  const result = await postgresQuery(
    `SELECT COALESCE(SUM(record_count), 0)::bigint AS total,
            COUNT(*)::integer AS matched,
            COALESCE(MAX(dirty), 0)::integer AS max_dirty
       FROM retained_size_stream
      WHERE connector_instance_id = $1
        AND stream = ANY($2::text[])`,
    [connectorInstanceId, streams]
  );
  const row = result.rows[0] || {};
  if (Number(row.matched || 0) !== streams.length) {
    return null;
  }
  if (Number(row.max_dirty || 0) !== 0) {
    return null;
  }
  return Number(row.total || 0);
}

async function postgresSemanticSearchVector({
  connectorInstanceId,
  scopeKeys,
  queryVector,
  limit,
  recordKeys,
}: Required<Pick<ConnectorStreamScope, "connectorInstanceId">> & {
  scopeKeys: readonly string[];
  queryVector: Iterable<number>;
  limit: number;
  recordKeys: readonly string[] | null;
}): Promise<SemanticHit[]> {
  const values = Array.from(queryVector || [], Number);
  const dims = values.length;
  // Typmods cannot be bound parameters; `dims` is validated as a small
  // positive integer (pgvector caps vectors at 16000 dims) before it is
  // interpolated. Non-finite query components cannot form a vector literal
  // and could never produce meaningful distances.
  if (!Number.isInteger(dims) || dims < 1 || dims > 16_000) {
    return [];
  }
  if (!values.every(Number.isFinite)) {
    return [];
  }
  const boundedLimit = Math.max(Number(limit) || 200, 1);
  const params: unknown[] = [connectorInstanceId, scopeKeys, `[${values.join(",")}]`, boundedLimit];
  let recordClause = "";
  if (Array.isArray(recordKeys)) {
    if (recordKeys.length === 0) {
      return [];
    }
    params.push(recordKeys);
    recordClause = `AND record_key COLLATE "C" = ANY($${params.length}::text[])`;
  }
  const broadProductionSearch = dims === 384 && !Array.isArray(recordKeys);
  const retainedEstimate = broadProductionSearch
    ? await postgresSemanticRetainedRowEstimate({ connectorInstanceId, scopeKeys })
    : null;
  // The candidate window takes a connector-wide ANN `LIMIT` before the grant
  // scope filter, so it approximates the scoped ranking. Completeness is
  // guaranteed downstream: a window that gives fewer rows than requested is
  // never taken as the answer. That check, not this condition, is what makes
  // the path safe.
  //
  // This condition is the cost guard. Without a known size (a sync is running)
  // the source may be large, so an index is used if there is one. The window is
  // only worth attempting over a verified-canonical HNSW index; while that index
  // is absent, still building, failed, or wrong-shaped, the windowed query
  // degrades to a full sequential scan, so the search would pay for two scans to
  // answer with the second. Go exact directly.
  const useCandidateWindow =
    broadProductionSearch &&
    (retainedEstimate === null || retainedEstimate > postgresSemanticExactMaxRows()) &&
    (await isPostgresSemanticInstanceHnswUsable(connectorInstanceId));
  const candidateLimit = useCandidateWindow ? postgresSemanticCandidateLimit(boundedLimit) : boundedLimit;
  // The HNSW default ef_search (40) would silently cap a larger overscan;
  // clamp to pgvector's [1, 1000] GUC range. Integer-validated above via
  // candidateLimit/boundedLimit (Number(...) || 200, Math.max 1).
  const efSearch = Math.min(Math.max(Math.trunc(candidateLimit), 40), 1000);
  const exactScopedQuery = postgresSemanticScopedSql({ dims, recordClause });
  const result = await withPostgresTransaction(async (client) => {
    await client.query(`SET LOCAL hnsw.ef_search = ${efSearch}`);
    if (isPostgresSemanticIterativeScanSupported()) {
      // Keep filtered HNSW scans exact-ordered and complete (pgvector >= 0.8).
      await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
    }
    if (useCandidateWindow) {
      // The live Postgres planner chooses the exact (connector_instance_id,
      // scope_key) btree path when both filters appear on the HNSW scan, which
      // turns large Gmail/ChatGPT semantic reads into multi-second full exact
      // scans. Keep the ANN boundary at the connector, then apply the grant
      // scope filter to that bounded candidate set. Scope keys are still
      // enforced before rows leave the database.
      // Bind the concrete instance while PostgreSQL is proving the partial predicate.
      await client.query("SET LOCAL plan_cache_mode = force_custom_plan");
      const windowed = await client.query(
        POSTGRES_SEMANTIC_CANDIDATE_WINDOW_SQL,
        [connectorInstanceId, scopeKeys, params[2], candidateLimit, boundedLimit]
      );
      // The window answers the request only when it filled the requested limit
      // after scope filtering. Otherwise the caller's scope is rare enough
      // inside this connector that the pre-scope cut discarded authorized rows,
      // or the index gave out early, which it does without a sign: the source
      // is known to hold more than the window.
      if (windowed.rows.length >= boundedLimit) {
        return windowed;
      }
      if (retainedEstimate === null || retainedEstimate > POSTGRES_SEMANTIC_SHORT_WINDOW_EXACT_MAX_ROWS) {
        // Too many to compare each one: PostgreSQL chooses the way, and the longer answer counts.
        const planned = await client.query(postgresSemanticScopedSql({ dims, mayUseIndex: true }), params);
        return planned.rows.length >= windowed.rows.length ? planned : windowed;
      }
    }
    // The <= LIMIT rows are re-sorted below under the same total order the
    // JSONB brute-force path used.
    return client.query(exactScopedQuery, params);
  });
  return result.rows
    .map((row) => ({
      connectorId: row.connector_id,
      connectorInstanceId: row.connector_instance_id,
      // Zero-magnitude embeddings score NaN under pgvector cosine distance;
      // the JS path scored them Infinity. Normalize for parity.
      distance: Number.isNaN(Number(row.distance)) ? Number.POSITIVE_INFINITY : Number(row.distance),
      recordKey: row.record_key,
      scopeKey: row.scope_key,
    }))
    .sort(compareSemanticHits);
}

// One allowance for the JSONB ranking work across all plans in a request.
export const POSTGRES_SEMANTIC_JSONB_SCAN_MS = 2_000;

interface SemanticJsonbRow {
  connector_id: string;
  connector_instance_id: string;
  embedding: unknown;
  record_key: string;
  scope_key: string;
}

function retainSemanticHit(hits: SemanticHit[], hit: SemanticHit, limit: number): void {
  const worst = hits.at(-1);
  if (hits.length === limit && worst && compareSemanticHits(hit, worst) >= 0) return;
  let start = 0;
  let end = hits.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    const candidate = hits[middle] as SemanticHit;
    if (compareSemanticHits(hit, candidate) < 0) end = middle;
    else start = middle + 1;
  }
  hits.splice(start, 0, hit);
  if (hits.length > limit) hits.pop();
}

export async function postgresSemanticSearch({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  scopeKeys,
  queryVector,
  limit = 200,
  recordKeys = null,
  deadline = Date.now() + POSTGRES_SEMANTIC_JSONB_SCAN_MS,
  onIncomplete,
  signal,
}: ConnectorStreamScope & {
  scopeKeys: readonly string[];
  queryVector: readonly number[];
  limit?: number;
  recordKeys?: readonly string[] | null;
  deadline?: number | undefined;
  onIncomplete?: (() => void) | undefined;
  signal?: AbortSignal | undefined;
}): Promise<SemanticHit[]> {
  signal?.throwIfAborted();
  if (isPostgresSemanticVectorEmbedding()) {
    return postgresSemanticSearchVector({ connectorInstanceId, limit, queryVector, recordKeys, scopeKeys });
  }
  const hitLimit = Math.trunc(limit);
  if (scopeKeys.length === 0 || recordKeys?.length === 0 || !Number.isSafeInteger(hitLimit) || hitLimit <= 0) return [];
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    onIncomplete?.();
    return [];
  }

  const hits: SemanticHit[] = [];
  const pageSize = Math.min(256, hitLimit * 4);
  const timeout = AbortSignal.timeout(remainingMs);
  const scanSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;

  let complete: boolean;
  try {
    // A read snapshot prevents concurrent writes from moving rows behind our cursor.
    complete = await runPostgresTransaction<PostgresTransactionClient, boolean>(getPostgresPool(), async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      for (const scopeKey of new Set(scopeKeys)) {
        const params: unknown[] = [connectorInstanceId, scopeKey, pageSize];
        const recordClause = recordKeys ? 'AND record_key COLLATE "C" = ANY($4::text[])' : "";
        if (recordKeys) params.push(recordKeys);
        let after: string | undefined;
        for (;;) {
          scanSignal.throwIfAborted();
          const pageMs = deadline - Date.now();
          if (pageMs <= 0) return false;
          // biome-ignore lint/performance/noAwaitInLoops: This statement narrows the timeout on the page's own connection.
          await client.query(`SET LOCAL statement_timeout = ${pageMs}`);
          scanSignal.throwIfAborted();
          const afterClause = after === undefined ? "" : `AND record_key COLLATE "C" > $${params.length + 1}`;
          // biome-ignore lint/performance/noAwaitInLoops: Each page starts after the preceding page's last key.
          const page = await client.query<SemanticJsonbRow>(
            `SELECT connector_id, connector_instance_id, scope_key, record_key, embedding
               FROM semantic_search_blob
              WHERE connector_instance_id = $1
                AND scope_key COLLATE "C" = $2
                ${recordClause}
                ${afterClause}
              ORDER BY record_key COLLATE "C"
              LIMIT $3`,
            after === undefined ? params : [...params, after]
          );
          scanSignal.throwIfAborted();
          for (const row of page.rows) {
            retainSemanticHit(hits, {
              connectorId: row.connector_id,
              connectorInstanceId: row.connector_instance_id,
              distance: cosineDistance(queryVector, Array.isArray(row.embedding) ? row.embedding : []),
              recordKey: row.record_key,
              scopeKey: row.scope_key,
            }, hitLimit);
          }
          const last = page.rows.at(-1);
          if (!last || page.rows.length < pageSize) break;
          after = last.record_key;
        }
      }
      return true;
    }, {
      bounds: { phaseTimeoutMs: remainingMs },
      liveness: {
        boundMs: remainingMs,
        // The transaction is read-only, so a lost COMMIT acknowledgement cannot hide a write.
        commitInDoubt: (cause) => new Error("Could not finish the meaning search snapshot", { cause }),
        signal: scanSignal,
      },
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (!timeout.aborted && !asPostgresStatementTimeoutError(error)) throw error;
    complete = false;
  }
  if (!complete) onIncomplete?.();
  return hits;
}

export async function postgresGetSemanticRecord({
  connectorId,
  connectorInstanceId = defaultConnectorInstanceId(connectorId),
  stream,
  recordKey,
}: RecordScope) {
  const result = await postgresQuery(
    `SELECT emitted_at, record_json
     FROM records
     WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3 AND deleted = FALSE`,
    [connectorInstanceId, stream, recordKey]
  );
  return result.rows[0] || null;
}
