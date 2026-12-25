// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The PostgreSQL statements of the word upgrade (`search-words-upgrade.ts`, which
 * says why it reads in storage order). The table holds every person's words, so
 * each statement needs an install-wide scope.
 */

import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import { postgresBulkQuery, withPostgresBulkTransaction } from "../postgres-storage.ts";
import { POSTGRES_WORDS_SUFFIX } from "../search-words.ts";
import { assertCurrentStorageGeneration } from "../storage-generation.ts";

export interface OldWordsStream {
  connector_instance_id: string;
  fields_fingerprint: string;
  stream: string;
}

export interface OldWordsRow {
  connector_instance_id: string;
  field: string;
  id: string;
  record_key: string;
  stream: string;
  text: string;
  xmin: string;
}

/**
 * Streams with a saved position but without this splitter's mark. A stream without a position was never
 * complete, so it keeps its full pass. A stream whose declared fields changed too gets the mark here and still
 * its full pass afterwards, because the fields in its fingerprint differ from the declared ones.
 */
export async function listOldWordsStreams(scope: SystemScope): Promise<OldWordsStream[]> {
  requireSystemScope(scope);
  const result = await postgresBulkQuery<OldWordsStream & Record<string, unknown>>(
    `SELECT connector_instance_id, stream, fields_fingerprint
       FROM lexical_search_meta
      WHERE indexed_through_version IS NOT NULL
        AND fields_fingerprint NOT LIKE '%|words:%'`
  );
  return result.rows;
}

/** `file` changes when PostgreSQL rewrites the table, for example for VACUUM FULL; row addresses then mean nothing. */
export async function readWordTableExtent(): Promise<{ blocks: number; file: string }> {
  const result = await postgresBulkQuery<{ blocks: string; file: string }>(
    `SELECT pg_relation_filenode('lexical_search_index'::regclass)::text AS file,
            (pg_relation_size('lexical_search_index'::regclass) / current_setting('block_size')::int)::text AS blocks`
  );
  const row = result.rows[0];
  return { blocks: Number(row?.blocks ?? 0), file: row?.file ?? "" };
}

export async function readOldWordsRows(
  scope: SystemScope,
  streams: readonly OldWordsStream[],
  from: number,
  to: number
): Promise<OldWordsRow[]> {
  requireSystemScope(scope);
  const result = await postgresBulkQuery<OldWordsRow & Record<string, unknown>>(
    `SELECT l.ctid::text AS id, l.xmin::text AS xmin, l.value AS text,
            l.connector_instance_id, l.stream, l.record_key, l.field
       FROM lexical_search_index l
       JOIN unnest($1::text[], $2::text[]) AS s(connector_instance_id, stream)
         ON s.connector_instance_id = l.connector_instance_id AND s.stream = l.stream
      WHERE l.ctid >= format('(%s,0)', $3::bigint)::tid AND l.ctid < format('(%s,0)', $4::bigint)::tid`,
    [streams.map((row) => row.connector_instance_id), streams.map((row) => row.stream), from, to]
  );
  return result.rows;
}

/**
 * Writes the documents that differ. `held` counts the rows left out because another writer held them.
 *
 * The address, `xmin` and the key together name one version of one row, so a row written
 * since it was read is left alone: its writer used the present splitter. The key matters
 * when PostgreSQL rewrites the table: rows of one transaction then swap addresses. Held rows are skipped
 * and never waited for, so this cannot close a deadlock with a sync that writes the
 * same rows in another order.
 */
export async function writeNewDocuments(
  scope: SystemScope,
  rows: readonly (OldWordsRow & { document: string })[],
  generation: number
): Promise<{ changed: number; held: number }> {
  requireSystemScope(scope);
  return await withPostgresBulkTransaction(async (client) => {
    assertCurrentStorageGeneration(generation);
    const result = await client.query<{ changed: number; differing: number }>(
      `WITH differing AS MATERIALIZED (
         SELECT l.ctid AS id, u.xmin, u.document::tsvector AS document
           FROM unnest($1::tid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
             AS u(id, xmin, document, connector_instance_id, stream, record_key, field)
           JOIN lexical_search_index l ON l.ctid = u.id
          WHERE l.xmin::text = u.xmin
            AND (l.connector_instance_id, l.stream, l.record_key, l.field)
              = (u.connector_instance_id, u.stream, u.record_key, u.field)
            AND l.document IS DISTINCT FROM u.document::tsvector
       ), mine AS MATERIALIZED (
         SELECT l.ctid AS id, d.document
           FROM differing d
           JOIN lexical_search_index l ON l.ctid = d.id
          WHERE l.xmin::text = d.xmin
            FOR UPDATE OF l SKIP LOCKED
       ), written AS (
         UPDATE lexical_search_index l SET document = mine.document FROM mine WHERE l.ctid = mine.id
       )
       SELECT (SELECT COUNT(*) FROM differing)::int AS differing, (SELECT COUNT(*) FROM mine)::int AS changed`,
      [
        rows.map((row) => row.id),
        rows.map((row) => row.xmin),
        rows.map((row) => row.document),
        rows.map((row) => row.connector_instance_id),
        rows.map((row) => row.stream),
        rows.map((row) => row.record_key),
        rows.map((row) => row.field),
      ]
    );
    const { changed = 0, differing = 0 } = result.rows[0] ?? {};
    return { changed, held: differing - changed };
  });
}

/** All rows now have the present words. A stream that was reset or rebuilt meanwhile has another fingerprint or no position. */
export async function markWordsReplaced(
  scope: SystemScope,
  streams: readonly OldWordsStream[],
  generation: number
): Promise<void> {
  requireSystemScope(scope);
  await withPostgresBulkTransaction(async (client) => {
    assertCurrentStorageGeneration(generation);
    await client.query(
      `UPDATE lexical_search_meta m
          SET fields_fingerprint = m.fields_fingerprint || $4, updated_at = $5
         FROM unnest($1::text[], $2::text[], $3::text[]) AS s(connector_instance_id, stream, fields_fingerprint)
        WHERE m.connector_instance_id = s.connector_instance_id AND m.stream = s.stream
          AND m.fields_fingerprint = s.fields_fingerprint AND m.indexed_through_version IS NOT NULL`,
      [
        streams.map((row) => row.connector_instance_id),
        streams.map((row) => row.stream),
        streams.map((row) => row.fields_fingerprint),
        POSTGRES_WORDS_SUFFIX,
        new Date().toISOString(),
      ]
    );
  });
}
