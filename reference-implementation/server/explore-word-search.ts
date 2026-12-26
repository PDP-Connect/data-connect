// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The storage side of `rs.explore.word_search` on SQLite and PostgreSQL. See operations/rs-explore-word-search. */

import { setImmediate as yieldImmediate } from "node:timers/promises";
import { iterateDynamicSqlAcknowledged } from "../lib/db.ts";
import type { ExploreTimelinePartition } from "../operations/rs-explore-timeline/index.ts";
import { partitionKey, type WordSearchDependencies } from "../operations/rs-explore-word-search/index.ts";
import { buildExploreTimelineDeps } from "./explore-timeline-substrate.ts";
import { type PersonScope, postgresPersonConnectionFilter, requirePersonScope, sqlitePersonConnectionFilter } from "./person-scope.ts";
import { isPostgresStorageBackend, PostgresStatementTimeoutError, postgresQuery, postgresQueryBounded } from "./postgres-storage.ts";
import { lexicalStreamGaps } from "./search.ts";
import { mapSearchFanout } from "./search-fanout.ts";
import { ftsUserTextQuery, postgresWordQuery, searchExcerpt } from "./search-words.ts";

/** Up to this many matches are read and sorted by date. With more, the records are walked from the newest back. */
export const NAMED_MATCHES = { postgres: 5000, sqlite: 20_000 };
/** PostgreSQL may take this long to name the matches; after that the records are walked. */
const NAMING_TIMEOUT_MS = 1000;

type SearchManifest = Parameters<typeof lexicalStreamGaps>[0]["manifest"];
interface MatchRow extends Record<string, unknown> {
  connector_instance_id: string;
  record_key: string;
  stream: string;
}

/** The manifests of the services this person has connections to. */
async function readManifests(person: PersonScope): Promise<Map<string, SearchManifest>> {
  const isPostgres = isPostgresStorageBackend();
  const sql = `SELECT connector_id, manifest FROM connectors WHERE connector_id IN (
    SELECT connector_id FROM connector_instances WHERE owner_subject_id = ${isPostgres ? "$1" : "?"})`;
  const rows = isPostgres
    ? (await postgresQuery<{ connector_id: string; manifest: unknown }>(sql, [person.personId])).rows
    : [...iterateDynamicSqlAcknowledged<{ connector_id: string; manifest: unknown }>(sql, [person.personId])];
  return new Map(
    rows.flatMap(({ connector_id: id, manifest }) => {
      const parsed = (typeof manifest === "string" ? JSON.parse(manifest) : manifest) as SearchManifest | null;
      return Array.isArray(parsed?.streams) ? [[id, parsed] as const] : [];
    })
  );
}

function sqliteMatches(q: string, person: PersonScope, cap: number): MatchRow[] | null {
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

async function postgresMatches(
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

export async function buildWordSearchDeps(
  scope: PersonScope,
  q: string,
  { namedMatches, walkRecords }: { namedMatches?: number; walkRecords?: number } = {}
): Promise<WordSearchDependencies> {
  const person = requirePersonScope(scope);
  const isPostgres = isPostgresStorageBackend();
  const manifests = await readManifests(person);
  const fieldsOf = (connectorType: string, stream: string): readonly string[] => {
    const declared: { query?: unknown } | undefined = manifests.get(connectorType)?.streams.find(({ name }) => name === stream);
    return (declared?.query as { search?: { lexical_fields?: string[] } } | undefined)?.search?.lexical_fields ?? [];
  };
  const postgresQueryText = isPostgres ? (postgresWordQuery(q)?.document ?? null) : null;
  const timeline = buildExploreTimelineDeps(person);
  const connectorTypes = new Map<string, string>();

  return {
    excerpt({ connectorType, data, inWordIndex, stream }) {
      // Where the word index can say it, the index decides (a very long text is not in it to the end).
      if (inWordIndex === false || !data || typeof data !== "object") {
        return null;
      }
      for (const field of fieldsOf(connectorType, stream)) {
        const text = (data as Record<string, unknown>)[field];
        const excerpt = typeof text === "string" && text.length > 0 ? searchExcerpt(text, q) : null;
        if (excerpt !== null) {
          return excerpt;
        }
      }
      return null;
    },
    async indexIncomplete(partitions) {
      const byInstance = new Map<string, ExploreTimelinePartition[]>();
      for (const partition of partitions) {
        const list = byInstance.get(partition.connectorId) ?? [];
        list.push(partition);
        byInstance.set(partition.connectorId, list);
      }
      const gaps = await mapSearchFanout(
        [...byInstance.entries()],
        async ([connectorInstanceId, own]) => {
          const manifest = manifests.get(own[0]?.connectorType ?? "");
          return manifest
            ? (await lexicalStreamGaps({
                connectorInstanceId,
                manifest,
                planEntries: own.map(({ connectorType, stream }) => ({
                  searchableFields: [...fieldsOf(connectorType, stream)],
                  streamName: stream,
                })),
              })).size
            : 0;
        },
        { isPostgres }
      );
      return gaps.some((count) => count > 0);
    },
    isSearchable(partition) {
      connectorTypes.set(partition.connectorId, partition.connectorType);
      return fieldsOf(partition.connectorType, partition.stream).length > 0;
    },
    async matchingKeys(partitions) {
      const cap = namedMatches ?? (isPostgres ? NAMED_MATCHES.postgres : NAMED_MATCHES.sqlite);
      let rows: MatchRow[] | null;
      if (isPostgres) {
        rows = postgresQueryText === null ? [] : await postgresMatches(postgresQueryText, person, partitions, cap);
      } else {
        rows = sqliteMatches(q, person, cap);
      }
      if (rows === null) {
        return null;
      }
      const wanted = new Set(partitions.map(partitionKey));
      const keys = new Map<string, Set<string>>();
      for (const row of rows) {
        const key = partitionKey({ connectorId: row.connector_instance_id, stream: row.stream });
        if (wanted.has(key)) {
          keys.set(key, (keys.get(key) ?? new Set()).add(row.record_key));
        }
      }
      return new Map([...keys].map(([key, found]) => [key, [...found]]));
    },
    timeline: {
      ...timeline,
      async fetchPartitionPage(input) {
        if (!isPostgres) {
          await yieldImmediate(); // SQLite reads hold the server: let other requests in between two pieces
        }
        return timeline.fetchPartitionPage(
          postgresQueryText === null
            ? input
            : {
                ...input,
                wordIndex: {
                  fields: fieldsOf(connectorTypes.get(input.connectorId) ?? "", input.stream),
                  query: postgresQueryText,
                },
              }
        );
      },
    },
    walkRecords,
  };
}
