// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What "Newest first" in Explore asks the database: whose services there are, and which records the word index names. */

import { iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import type { ExploreTimelinePartition } from "../../operations/rs-explore-timeline/index.ts";
import { type PersonScope, postgresPersonConnectionFilter, sqlitePersonConnectionFilter } from "../person-scope.ts";
import { isPostgresStorageBackend, PostgresStatementTimeoutError, postgresQuery, postgresQueryBounded } from "../postgres-storage.ts";
import { ftsUserTextQuery } from "../search-words.ts";

/** PostgreSQL may take this long to name the matches; after that the records are walked. */
const NAMING_TIMEOUT_MS = 1000;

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
export function sqliteWordMatches(q: string, person: PersonScope, cap: number): MatchRow[] | null {
  const words = ftsUserTextQuery(q);
  const own = sqlitePersonConnectionFilter(person);
  const rows: MatchRow[] = [];
  // The first row says how many matches the index holds, counted up to the cap from the word index alone. That covers
  // everybody on the server and only decides how to search. The matches themselves are this person's, and are read only
  // when the count is within the cap.
  for (const { matches, ...row } of iterateDynamicSqlAcknowledged<MatchRow & { matches: number | null }>(
    `WITH size AS MATERIALIZED (
       SELECT COUNT(*) AS n FROM (
         SELECT rowid FROM lexical_search_index WHERE lexical_search_index MATCH ? LIMIT ${cap + 1}
       )
     )
     SELECT n AS matches, NULL AS connector_instance_id, NULL AS stream, NULL AS record_key FROM size
     UNION ALL
     SELECT NULL, connector_instance_id, stream, record_key FROM lexical_search_index
      WHERE (SELECT n FROM size) <= ${cap} AND lexical_search_index MATCH ? AND ${own.sql}`,
    [words, words, ...own.binds]
  )) {
    if (matches === null) {
      rows.push(row as MatchRow);
    } else if (matches > cap) {
      return null;
    }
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
