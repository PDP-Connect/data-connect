// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `rs.explore.word_search`: the records that contain the searched words, newest first.
 *
 * It is the Explore timeline's walk (same date, same fixed set of records, same person filter), showing only matches.
 * When the word index names few enough matches, only those records are read. When there are too many, the walk looks at
 * records from the newest back and checks each one. A request looks at `WALK_RECORDS` records at most and then says how
 * far back it got; the reader asks again from there.
 *
 * A "screen" is one page of results, and it can take several requests to fill. The cursor holds where the walk stands
 * and which records the screen shows. Reading a screen again reads exactly those records, so records that arrive later
 * neither move nor hide anything, and no walk is repeated.
 *
 * Boundary rules: as `rs-explore-timeline`. Reads go through the dependencies; no server module is imported.
 */

import { setImmediate as yieldImmediate } from "node:timers/promises";
import {
  buildUpcomingNextCursor,
  compareRowsDesc,
  type ExploreTimelineDependencies,
  type ExploreTimelineOutput,
  type ExploreTimelinePartition,
  type ExploreTimelineRecord,
  executeExploreUpcoming,
  isCursorHandle,
  normalizeLimit,
  normalizeScope,
  type PartitionBucket,
  type PartitionCursorPosition,
  type PartitionPageInput,
  type PartitionPageResult,
  type PartitionRow,
  partitionRowToRecord,
  pinPlacementMode,
  type PlacementMode,
  refillBucket,
  requireCursorPlacement,
  staleExploreCursor,
} from "../rs-explore-timeline/index.ts";

/** Records one request looks at while it walks. A number, not a time, so that the work of a request is known. */
export const WALK_RECORDS = 5000;
/** The walk starts with a small piece of each partition and doubles it whenever it is used up, to this size at most. */
const WALK_PIECE = 500;
const TURN_MS = 20;

type RecordContent = Pick<PartitionRow, "connectorId" | "connectorType" | "data" | "inWordIndex" | "stream">;

export interface WordSearchDependencies {
  /** The excerpt around the words, matches marked; null when the record does not contain them. */
  excerpt: (row: RecordContent) => string | null;
  /** Whether part of these partitions is missing from the word index right now. */
  indexIncomplete: (partitions: readonly ExploreTimelinePartition[]) => Promise<boolean>;
  isSearchable: (partition: ExploreTimelinePartition) => boolean;
  /** The matches by partition (`partitionKey`), or null when there are too many to read them all. */
  matchingKeys: (partitions: readonly ExploreTimelinePartition[]) => Promise<ReadonlyMap<string, readonly string[]> | null>;
  timeline: ExploreTimelineDependencies;
  /** Tests make it small. */
  walkRecords?: number | undefined;
}

export interface WordSearchInput {
  readonly connectionIds?: readonly string[] | null;
  readonly cursor?: string | null | undefined;
  readonly excludeConnectionIds?: readonly string[] | null;
  readonly excludeStreams?: readonly string[] | null;
  readonly limit?: number | null;
  /**
   * What to do with `cursor`: "next" starts the screen after it, "fill" goes on with its unfinished screen and returns
   * only what it adds, "again" returns its screen as it is.
   */
  readonly read?: "again" | "fill" | "next";
  readonly streams?: readonly string[] | null;
  /** Upcoming records are read only when this is set. */
  readonly upcomingLimit?: number | null;
}

export interface WordSearchRecord extends ExploreTimelineRecord {
  readonly snippet?: { readonly text: string };
}

export interface WordSearchOutput extends Omit<ExploreTimelineOutput, "data" | "upcoming"> {
  readonly data: readonly WordSearchRecord[];
  /** The cursor of this screen, also when nothing follows it. */
  readonly page_cursor: string;
  /** Set when the screen is not full and older records were not looked at yet: the date the walk got to. */
  readonly searched_back_to: string | null;
  readonly upcoming: readonly WordSearchRecord[];
  /** Part of the data is missing from the word index, so matches can be missing too. */
  readonly words_incomplete: boolean;
}

interface ShownRecord {
  readonly connectorId: string;
  readonly recordKey: string;
  readonly stream: string;
}

interface WordSearchCursor {
  readonly incomplete: boolean;
  readonly kind: "words";
  readonly nowCeiling: string;
  /** Where the walk stands in each partition that has more. */
  readonly partitions: readonly PartitionCursorPosition[];
  readonly placementMode: PlacementMode;
  readonly searchedBackTo: string | null;
  readonly shown: readonly ShownRecord[];
  readonly snapshotAt: string;
  readonly snapshotSeq: number;
  readonly version: 1;
  /** There were too many matches to name them all: later requests walk without counting again. */
  readonly walks: boolean;
}

export const partitionKey = (partition: { readonly connectorId: string; readonly stream: string }): string =>
  `${partition.connectorId}\0${partition.stream}`;

async function loadCursor(cursor: string, deps: ExploreTimelineDependencies): Promise<WordSearchCursor> {
  const blob = isCursorHandle(cursor) ? await deps.loadCursorBlob?.(cursor) : cursor;
  let payload: Partial<WordSearchCursor> | null = null;
  try {
    payload = blob ? (JSON.parse(Buffer.from(blob, "base64url").toString("utf8")) as Partial<WordSearchCursor>) : null;
  } catch {
    // Not a cursor of this search: refused below.
  }
  if (payload?.kind !== "words" || payload.version !== 1 || !Array.isArray(payload.partitions) || !Array.isArray(payload.shown)) {
    throw staleExploreCursor();
  }
  return payload as WordSearchCursor;
}

const newBucket = (partition: ExploreTimelinePartition, position: PartitionCursorPosition | null): PartitionBucket => ({
  buffer: [],
  cursorPosition: position?.lastRecordKey == null ? null : position,
  exhausted: false,
  partition,
});

interface Walk {
  readonly deps: ExploreTimelineDependencies;
  readonly nowCeiling: string;
  readonly snapshotSeq: number;
}

/** Takes rows from the newest back until `room` matches are found, `records` were looked at, or nothing is left. */
async function walkBack(
  buckets: readonly PartitionBucket[],
  { deps, nowCeiling, snapshotSeq }: Walk,
  { excerpt, records, room }: { excerpt: WordSearchDependencies["excerpt"]; records: number; room: number }
): Promise<{ found: WordSearchRecord[]; stoppedAt: string | null }> {
  const refill = (bucket: PartitionBucket, size: number) =>
    refillBucket(bucket, snapshotSeq, size, deps, nowCeiling, "desc");
  const firstPiece = Math.max(room, 10);
  const pieces = new Map<PartitionBucket, number>();
  await Promise.all(buckets.map((bucket) => refill(bucket, firstPiece)));
  const found: WordSearchRecord[] = [];
  let turnStarted = performance.now();
  let stoppedAt: string | null = null;
  for (let seen = 0; found.length < room; seen += 1) {
    let newest: PartitionBucket | null = null;
    for (const bucket of buckets) {
      if (bucket.buffer.length === 0 && !bucket.exhausted) {
        const piece = Math.min(2 * (pieces.get(bucket) ?? firstPiece), WALK_PIECE);
        pieces.set(bucket, piece);
        // biome-ignore lint/performance/noAwaitInLoops: the next row can only be chosen when every partition shows its first.
        await refill(bucket, piece);
      }
      const [head] = bucket.buffer;
      if (head && (newest === null || compareRowsDesc(head, newest.buffer[0] as PartitionRow) < 0)) {
        newest = bucket;
      }
    }
    if (newest === null) {
      return { found, stoppedAt: null };
    }
    if (seen === records) {
      return { found, stoppedAt };
    }
    const row = newest.buffer.shift() as PartitionRow;
    newest.cursorPosition = {
      connectorId: row.connectorId,
      lastRecordKey: row.recordKey,
      lastSemanticTime: row.semanticTime,
      stream: row.stream,
    };
    stoppedAt = row.semanticTime;
    const text = excerpt(row);
    if (text !== null) {
      found.push({ ...partitionRowToRecord(row), snippet: { text } });
    }
    if (performance.now() - turnStarted > TURN_MS) {
      await yieldImmediate(); // other requests go in between
      turnStarted = performance.now();
    }
  }
  return { found, stoppedAt: null };
}

/**
 * A page of a partition's named matches. Each of them is read to know its date, so a long list is read in pieces, and
 * other requests go in between.
 */
async function namedPage(
  page: PartitionPageInput,
  keys: readonly string[],
  deps: ExploreTimelineDependencies
): Promise<PartitionPageResult> {
  let rows: PartitionRow[] = [];
  let hasMore = false;
  for (let start = 0; start < keys.length; start += WALK_PIECE) {
    // biome-ignore lint/performance/noAwaitInLoops: one piece at a time is the point.
    const piece = await deps.fetchPartitionPage({ ...page, recordKeys: keys.slice(start, start + WALK_PIECE) });
    rows = [...rows, ...piece.rows].sort(compareRowsDesc);
    hasMore ||= piece.hasMore || rows.length > page.limit;
    rows = rows.slice(0, page.limit);
  }
  return { hasMore, rows };
}

/** The records of a screen as they are now, in the order they were shown; a deleted one is left out. */
async function readShown(
  shown: readonly ShownRecord[],
  { deps, snapshotSeq }: Walk,
  excerpt: WordSearchDependencies["excerpt"]
): Promise<WordSearchRecord[]> {
  const byPartition = new Map<string, ShownRecord[]>();
  for (const record of shown) {
    const list = byPartition.get(partitionKey(record)) ?? [];
    list.push(record);
    byPartition.set(partitionKey(record), list);
  }
  const rows = new Map<string, PartitionRow>();
  await Promise.all(
    [...byPartition.entries()].map(async ([key, records]) => {
      const [{ connectorId, stream }] = records as [ShownRecord];
      const page = await deps.fetchPartitionPage({
        afterPosition: null,
        connectorId,
        limit: records.length,
        recordKeys: records.map((record) => record.recordKey),
        snapshotSeq,
        stream,
      });
      for (const row of page.rows) {
        rows.set(`${key}\0${row.recordKey}`, row);
      }
    })
  );
  return shown.flatMap((record) => {
    const row = rows.get(`${partitionKey(record)}\0${record.recordKey}`);
    const text = row ? excerpt(row) : null;
    return row ? [{ ...partitionRowToRecord(row), ...(text !== null && { snippet: { text } }) }] : [];
  });
}

export async function executeExploreWordSearch(
  input: WordSearchInput,
  search: WordSearchDependencies
): Promise<WordSearchOutput> {
  const { deps, placementMode } = await pinPlacementMode(search.timeline);
  const limit = normalizeLimit(input.limit);
  const read = input.cursor ? (input.read ?? "next") : "next";
  const from = input.cursor ? await loadCursor(input.cursor, deps) : null;
  if (from) {
    requireCursorPlacement(from, placementMode);
  }
  const now = deps.now ? deps.now() : new Date().toISOString();
  const nowCeiling = from?.nowCeiling ?? now;
  const snapshotAt = from?.snapshotAt ?? now;
  const snapshotSeq = from?.snapshotSeq ?? (await deps.fetchSnapshotAnchor())?.snapshotSeq ?? 0;
  const partitions = (
    await deps.listPartitions({
      connectionIds: normalizeScope(input.connectionIds),
      excludeConnectionIds: normalizeScope(input.excludeConnectionIds),
      excludeStreams: normalizeScope(input.excludeStreams),
      streams: normalizeScope(input.streams),
    })
  ).filter(search.isSearchable);
  const walk: Walk = { deps, nowCeiling, snapshotSeq };

  let data: WordSearchRecord[];
  let screen: WordSearchCursor;
  if (from && read === "again") {
    const visible = new Set(partitions.map(partitionKey));
    data = await readShown(from.shown.filter((record) => visible.has(partitionKey(record))), walk, search.excerpt);
    screen = from;
  } else {
    const positions = from && new Map(from.partitions.map((position) => [partitionKey(position), position]));
    const active = positions ? partitions.filter((partition) => positions.has(partitionKey(partition))) : partitions;
    const incomplete = from ? from.incomplete : await search.indexIncomplete(partitions);
    const keys = active.length > 0 && !from?.walks ? await search.matchingKeys(active) : null;
    const buckets = active
      .filter((partition) => keys === null || keys.has(partitionKey(partition)))
      .map((partition) => newBucket(partition, positions?.get(partitionKey(partition)) ?? null));
    const before = from && read === "fill" ? from.shown : [];
    const { found, stoppedAt } = await walkBack(
      buckets,
      {
        ...walk,
        deps: keys
          ? { ...deps, fetchPartitionPage: (page) => namedPage(page, keys.get(partitionKey(page)) ?? [], deps) }
          : deps,
      },
      {
        excerpt: search.excerpt,
        // Named matches are few enough to look at all of them.
        records: keys ? Number.POSITIVE_INFINITY : (search.walkRecords ?? WALK_RECORDS),
        room: Math.max(0, limit - before.length),
      }
    );
    data = found;
    screen = {
      incomplete,
      kind: "words",
      nowCeiling,
      partitions: buckets
        .filter((bucket) => bucket.buffer.length > 0 || !bucket.exhausted)
        .map((bucket) => bucket.cursorPosition ?? {
          connectorId: bucket.partition.connectorId,
          lastRecordKey: null,
          lastSemanticTime: null,
          stream: bucket.partition.stream,
        }),
      placementMode,
      searchedBackTo: stoppedAt,
      shown: [
        ...before,
        ...found.map((record) => ({
          connectorId: record.connector_instance_id,
          recordKey: record.record_key,
          stream: record.stream,
        })),
      ],
      snapshotAt,
      snapshotSeq,
      version: 1,
      walks: keys === null,
    };
  }

  const pageCursor = screen === from ? (input.cursor as string) : await saveCursor(screen, deps);
  const ahead = input.upcomingLimit && deps.fetchUpcoming
    ? await deps.fetchUpcoming({
        afterPositions: null,
        computeTotal: false,
        limit: normalizeLimit(input.upcomingLimit),
        nowCeiling,
        partitions,
        snapshotSeq,
      })
    : { hasMore: false, nextPositions: [], rows: [], total: 0 };
  const upcomingCursor = await buildUpcomingNextCursor(ahead, { nowCeiling, placementMode, snapshotAt, snapshotSeq }, deps);
  const upcoming = ahead.rows.flatMap((row) => {
    const text = search.excerpt(row);
    return text === null ? [] : [{ ...partitionRowToRecord(row), snippet: { text } }];
  });
  const hasMore = screen.partitions.length > 0;
  const projected = (await deps.projectParentFacts?.([...data, ...upcoming], snapshotSeq)) ?? [...data, ...upcoming];
  return {
    data: projected.slice(0, data.length),
    has_more: hasMore,
    new_since_snapshot: 0,
    next_cursor: hasMore ? pageCursor : null,
    object: "list",
    page_cursor: pageCursor,
    searched_back_to: hasMore ? screen.searchedBackTo : null,
    snapshot_at: snapshotAt,
    upcoming: projected.slice(data.length),
    upcoming_has_more: upcomingCursor !== null,
    upcoming_next_cursor: upcomingCursor,
    upcoming_total: upcoming.length,
    words_incomplete: screen.incomplete,
  };
}

async function saveCursor(cursor: WordSearchCursor, deps: ExploreTimelineDependencies): Promise<string> {
  const blob = Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  return deps.saveCursorBlob ? await deps.saveCursorBlob(blob) : blob;
}

/** A later page of the upcoming records, without those that do not contain the words. */
export async function executeWordSearchUpcoming(
  input: { readonly limit?: number | null; readonly upcomingCursor: string },
  search: WordSearchDependencies
): ReturnType<typeof executeExploreUpcoming> {
  const page = await executeExploreUpcoming(input, search.timeline);
  return {
    ...page,
    upcoming: page.upcoming.flatMap((record) => {
      const text = search.excerpt({
        connectorId: record.connector_instance_id,
        connectorType: record.connector_id,
        data: record.data,
        stream: record.stream,
      });
      return text === null ? [] : [{ ...record, snippet: { text } }];
    }),
  };
}
