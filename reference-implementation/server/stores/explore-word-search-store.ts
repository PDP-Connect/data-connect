// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What "Newest first" in Explore asks the database: whose services there are, and which records the word index names. */

import { setImmediate as yieldImmediate } from "node:timers/promises";
import { iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import type { ExploreTimelinePartition } from "../../operations/rs-explore-timeline/index.ts";
import { type PersonScope, postgresPersonConnectionFilter, sqlitePersonConnectionFilter } from "../person-scope.ts";
import { isPostgresStorageBackend, PostgresStatementTimeoutError, postgresQuery, postgresQueryBounded } from "../postgres-storage.ts";
import { ftsUserTextQuery } from "../search-words.ts";

/** PostgreSQL may take this long to name the matches; after that the records are walked. */
const NAMING_TIMEOUT_MS = 1000;
const SQLITE_MATCHES_AT_ONCE = 500;

export interface MatchRow extends Record<string, unknown> {
  connector_instance_id: string;
  record_key: string;
  stream: string;
}

/** The saved manifests of the services this person has connections to. */
export async function readPersonConnectorManifests(person: PersonScope): Promise<{ connector_id: string; manifest: unknown }[]> {
  const isPostgres = isPostgresStorageBackend();
  const sql = `SELECT connector_id, manifest FROM connectors WHERE connector_id IN (
    SELECT connector_id FROM connector_instances WHERE owner_subject_id = ${isPostgres ? "$1" : "?"})`;
  return isPostgres
    ? (await postgresQuery<{ connector_id: string; manifest: unknown }>(sql, [person.personId])).rows
    : [...iterateDynamicSqlAcknowledged<{ connector_id: string; manifest: unknown }>(sql, [person.personId])];
}

/** The records of this person whose words match, from the word index; null when there are more than `cap`. */
export async function sqliteWordMatches(q: string, person: PersonScope, cap: number): Promise<MatchRow[] | null> {
  // The word index alone gives the row numbers, of everybody's matches on the server; their count only decides how to
  // search. The matches themselves are this person's.
  const found = [
    ...iterateDynamicSqlAcknowledged<{ id: number }>(
      `SELECT rowid AS id FROM lexical_search_index WHERE lexical_search_index MATCH ? LIMIT ${cap + 1}`,
      [ftsUserTextQuery(q)]
    ),
  ];
  if (found.length > cap) {
    return null;
  }
  const own = sqlitePersonConnectionFilter(person);
  const rows: MatchRow[] = [];
  // Each match is a read of its own, and a SQLite read holds the whole server: other requests go in between.
  for (let start = 0; start < found.length; start += SQLITE_MATCHES_AT_ONCE) {
    const ids = found.slice(start, start + SQLITE_MATCHES_AT_ONCE).map(({ id }) => id);
    rows.push(
      ...iterateDynamicSqlAcknowledged<MatchRow>(
        `SELECT connector_instance_id, stream, record_key
           FROM json_each(?) AS found CROSS JOIN lexical_search_index
          WHERE lexical_search_index.rowid = found.value AND ${own.sql}`,
        [JSON.stringify(ids), ...own.binds]
      )
    );
    // biome-ignore lint/performance/noAwaitInLoops: the pause between two pieces is the point.
    await yieldImmediate();
  }
  return rows;
}

/** The same on PostgreSQL, in these partitions; also null when it takes too long. */
export async function postgresWordMatches(
  query: string,
  person: PersonScope,
  partitions: readonly ExploreTimelinePartition[],
  cap: number
): Promise<MatchRow[] | null> {
  const own = postgresPersonConnectionFilter(person, 4);
  try {
    const { rows } = await postgresQueryBounded<MatchRow>(
      `SELECT connector_instance_id, stream, record_key FROM lexical_search_index
        WHERE connector_instance_id = ANY($1::text[]) AND stream = ANY($2::text[]) AND document @@ $3::tsquery
          AND ${own.sql}
        LIMIT ${cap + 1}`,
      [
        [...new Set(partitions.map((partition) => partition.connectorId))],
        [...new Set(partitions.map((partition) => partition.stream))],
        query,
        own.param,
      ],
      NAMING_TIMEOUT_MS
    );
    return rows.length > cap ? null : rows;
  } catch (error) {
    if (error instanceof PostgresStatementTimeoutError) {
      return null;
    }
    throw error;
  }
}
