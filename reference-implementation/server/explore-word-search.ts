// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The storage side of `rs.explore.word_search` on SQLite and PostgreSQL. See operations/rs-explore-word-search. */

import { setImmediate as yieldImmediate } from "node:timers/promises";
import type {
  ExploreTimelineDependencies,
  ExploreTimelinePartition,
  PartitionPageInput,
  PartitionPageResult,
  PartitionRow,
} from "../operations/rs-explore-timeline/index.ts";
import { partitionKey, type WordSearchDependencies } from "../operations/rs-explore-word-search/index.ts";
import { buildExploreTimelineDeps } from "./explore-timeline-substrate.ts";
import { type PersonScope, requirePersonScope } from "./person-scope.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { lexicalStreamGaps } from "./search.ts";
import { mapSearchFanout } from "./search-fanout.ts";
import { postgresWordQuery, searchExcerpt } from "./search-words.ts";
import {
  type MatchRow,
  postgresWordMatches,
  readPersonConnectorManifests,
  sqliteWordMatches,
} from "./stores/explore-word-search-store.ts";

/** Up to this many matches are read and sorted by date. With more, the records are walked from the newest back. */
export const NAMED_MATCHES = { postgres: 20_000, sqlite: 20_000 };

/** SQLite reads this many named records at once. */
const SQLITE_NAMED_PIECE = 500;

type SearchManifest = Parameters<typeof lexicalStreamGaps>[0]["manifest"];

/** The manifests of the services this person has connections to. */
async function readManifests(person: PersonScope): Promise<Map<string, SearchManifest>> {
  return new Map(
    (await readPersonConnectorManifests(person)).flatMap(({ connector_id: id, manifest }) => {
      const parsed = (typeof manifest === "string" ? JSON.parse(manifest) : manifest) as SearchManifest | null;
      return Array.isArray(parsed?.streams) ? [[id, parsed] as const] : [];
    })
  );
}

const bytesDescending = (a: string, b: string): number => Buffer.compare(Buffer.from(b), Buffer.from(a));
/** A SQLite page newest first: by bytes. JavaScript compares some characters, such as emoji, in another order. */
const compareSqliteRows = (a: PartitionRow, b: PartitionRow): number =>
  bytesDescending(a.semanticTime, b.semanticTime) || bytesDescending(a.recordKey, b.recordKey);

/**
 * A page of named records on SQLite, in the direction asked for. Each of them is read to know its date, and a SQLite
 * read holds the server, so a long list is read in pieces.
 */
async function sqliteNamedPage(
  input: PartitionPageInput,
  keys: readonly string[],
  pieceSize: number,
  fetchPage: ExploreTimelineDependencies["fetchPartitionPage"]
): Promise<PartitionPageResult> {
  const order =
    input.direction === "asc" ? (a: PartitionRow, b: PartitionRow) => compareSqliteRows(b, a) : compareSqliteRows;
  let rows: PartitionRow[] = [];
  let hasMore = false;
  for (let start = 0; start < keys.length; start += pieceSize) {
    // biome-ignore lint/performance/noAwaitInLoops: one piece at a time is the point.
    const piece = await fetchPage({ ...input, recordKeys: keys.slice(start, start + pieceSize) });
    rows = [...rows, ...piece.rows].sort(order);
    hasMore ||= piece.hasMore || rows.length > input.limit;
    rows = rows.slice(0, input.limit);
  }
  return { hasMore, rows };
}

export async function buildWordSearchDeps(
  scope: PersonScope,
  q: string,
  {
    namedMatches,
    namedPiece = SQLITE_NAMED_PIECE,
    walkRecords,
  }: { namedMatches?: number; namedPiece?: number; walkRecords?: number } = {}
): Promise<WordSearchDependencies> {
  const person = requirePersonScope(scope);
  const isPostgres = isPostgresStorageBackend();
  const manifests = await readManifests(person);
  const fieldsOf = (connectorType: string, stream: string): readonly string[] => {
    const declared = manifests.get(connectorType)?.streams.find(({ name }) => name === stream) as
      | { name: string; query?: { search?: { lexical_fields?: string[] } } }
      | undefined;
    return declared?.query?.search?.lexical_fields ?? [];
  };
  const postgresQueryText = isPostgres ? (postgresWordQuery(q)?.document ?? null) : null;
  const timeline = buildExploreTimelineDeps(person);
  const connectorTypes = new Map<string, string>();
  let sqliteTurn: Promise<void> = Promise.resolve();
  const sqlitePage: ExploreTimelineDependencies["fetchPartitionPage"] = async (input) => {
    // A SQLite read holds the server. Pages asked for together wait for each other here, so that other requests get in
    // between any two of them.
    sqliteTurn = sqliteTurn.then(() => yieldImmediate());
    await sqliteTurn;
    return timeline.fetchPartitionPage(input);
  };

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
        rows = postgresQueryText === null ? [] : await postgresWordMatches(postgresQueryText, person, partitions, cap);
      } else {
        rows = await sqliteWordMatches(q, person, cap);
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
          return input.recordKeys ? sqliteNamedPage(input, input.recordKeys, namedPiece, sqlitePage) : sqlitePage(input);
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
