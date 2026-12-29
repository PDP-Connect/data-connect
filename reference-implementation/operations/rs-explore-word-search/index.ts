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
 * Upcoming records (dated after the boundary) are the same walk, soonest first. Their total is given only when the walk
 * read all of them.
 *
 * A "screen" is one page of results, and it can take several requests to fill. The cursor holds where the walk stands
 * and which records the screen shows. Reading a screen again reads exactly those records, so records that arrive later
 * neither move nor hide anything, and no walk is repeated.
 *
 * Records with the same date have the order in which the database returns a page. The next page starts there in the same
 * order, so a page is never sorted again here. Between partitions only the first row of each is compared.
 *
 * Boundary rules: as `rs-explore-timeline`. Reads go through the dependencies; no server module is imported.
 */

import { setImmediate as yieldImmediate } from "node:timers/promises";
import {
  buildUpcomingNextCursor,
  compareRowsForDirection,
  type ExploreTimelineDependencies,
  type ExploreTimelineOutput,
  type ExploreTimelinePartition,
  type ExploreTimelineRecord,
  type executeExploreUpcoming,
  isCursorHandle,
  loadUpcomingCursor,
  normalizeLimit,
  normalizeScope,
  type PartitionBucket,
  type PartitionCursorPosition,
  type PartitionRow,
  partitionRowToRecord,
  pinPlacementMode,
  type PlacementMode,
  refillBucket,
  requireCursorPlacement,
  staleExploreCursor,
  type UpcomingPartitionPosition,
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

export interface WordSearchOutput extends Omit<ExploreTimelineOutput, "data" | "upcoming" | "upcoming_total"> {
  readonly data: readonly WordSearchRecord[];
  /** The cursor of this screen, also when nothing follows it. */
  readonly page_cursor: string;
  /** Set when the screen is not full and older records were not looked at yet: the date the walk got to. */
  readonly searched_back_to: string | null;
  readonly upcoming: readonly WordSearchRecord[];
  /** How many upcoming records match; absent when not all of them were read. */
  readonly upcoming_total?: number;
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

type MatchingKeys = Awaited<ReturnType<WordSearchDependencies["matchingKeys"]>>;

/** Reads only the named matches, when the word index could name them. */
const namedOnly = (deps: ExploreTimelineDependencies, keys: MatchingKeys): ExploreTimelineDependencies =>
  keys
    ? { ...deps, fetchPartitionPage: (page) => deps.fetchPartitionPage({ ...page, recordKeys: keys.get(partitionKey(page)) ?? [] }) }
    : deps;

const hasRest = (bucket: PartitionBucket): boolean => bucket.buffer.length > 0 || !bucket.exhausted;

/**
 * Takes rows in `direction` (newest or oldest first) until `room` matches are found, `records` were looked at, or
 * nothing is left.
 */
async function walkMatches(
  buckets: readonly PartitionBucket[],
  { deps, nowCeiling, snapshotSeq }: Walk,
  {
    direction,
    excerpt,
    records,
    room,
  }: { direction: "asc" | "desc"; excerpt: WordSearchDependencies["excerpt"]; records: number; room: number }
): Promise<{ found: WordSearchRecord[]; stoppedAt: string | null }> {
  const refill = (bucket: PartitionBucket, size: number) =>
    refillBucket(bucket, snapshotSeq, size, deps, nowCeiling, direction);
  const comesFirst = compareRowsForDirection(direction);
  const firstPiece = Math.max(room, 10);
  const pieces = new Map<PartitionBucket, number>();
  await Promise.all(buckets.map((bucket) => refill(bucket, firstPiece)));
  const found: WordSearchRecord[] = [];
  let turnStarted = performance.now();
  let stoppedAt: string | null = null;
  for (let seen = 0; found.length < room; seen += 1) {
    let next: PartitionBucket | null = null;
    for (const bucket of buckets) {
      if (bucket.buffer.length === 0 && !bucket.exhausted) {
        const piece = Math.min(2 * (pieces.get(bucket) ?? firstPiece), WALK_PIECE);
        pieces.set(bucket, piece);
        // biome-ignore lint/performance/noAwaitInLoops: the next row can only be chosen when every partition shows its first.
        await refill(bucket, piece);
      }
      const [head] = bucket.buffer;
      if (head && (next === null || comesFirst(head, next.buffer[0] as PartitionRow) < 0)) {
        next = bucket;
      }
    }
    if (next === null) {
      return { found, stoppedAt: null };
    }
    if (seen === records) {
      return { found, stoppedAt };
    }
    const row = next.buffer.shift() as PartitionRow;
    next.cursorPosition = {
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

/** The upcoming matches, soonest first, from these positions on; `nextPositions` is empty when all were read. */
async function walkAhead(
  partitions: readonly ExploreTimelinePartition[],
  {
    keys,
    positions,
    room,
  }: { keys: MatchingKeys; positions: ReadonlyMap<string, PartitionCursorPosition> | null; room: number },
  walk: Walk,
  search: WordSearchDependencies
): Promise<{ found: WordSearchRecord[]; nextPositions: UpcomingPartitionPosition[] }> {
  const buckets = partitions
    .filter((partition) => keys === null || keys.has(partitionKey(partition)))
    .map((partition) => newBucket(partition, positions?.get(partitionKey(partition)) ?? null));
  const { deps, nowCeiling } = walk;
  const ahead: ExploreTimelineDependencies = {
    ...deps,
    fetchPartitionPage: (page) => deps.fetchPartitionPage({ ...page, laterThan: nowCeiling, nowCeiling: null }),
  };
  const { found } = await walkMatches(buckets, { ...walk, deps: namedOnly(ahead, keys) }, {
    direction: "asc",
    excerpt: search.excerpt,
    records: keys ? Number.POSITIVE_INFINITY : (search.walkRecords ?? WALK_RECORDS),
    room,
  });
  const nextPositions = buckets.filter(hasRest).map(({ cursorPosition, partition }) => ({
    connectorId: partition.connectorId,
    connectorType: partition.connectorType,
    lastRecordKey: cursorPosition?.lastRecordKey ?? null,
    lastSemanticTime: cursorPosition?.lastSemanticTime ?? null,
    stream: partition.stream,
  }));
  return { found, nextPositions };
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
  // Upcoming matches can be in any partition. A first screen reads the keys of all of them for the past already.
  let allKeys: MatchingKeys | undefined;
  if (from && read === "again") {
    const visible = new Set(partitions.map(partitionKey));
    data = await readShown(from.shown.filter((record) => visible.has(partitionKey(record))), walk, search.excerpt);
    screen = from;
  } else {
    const positions = from && new Map(from.partitions.map((position) => [partitionKey(position), position]));
    const active = positions ? partitions.filter((partition) => positions.has(partitionKey(partition))) : partitions;
    const incomplete = from ? from.incomplete : await search.indexIncomplete(partitions);
    const keys = active.length > 0 && !from?.walks ? await search.matchingKeys(active) : null;
    if (!from) {
      allKeys = keys;
    }
    const buckets = active
      .filter((partition) => keys === null || keys.has(partitionKey(partition)))
      .map((partition) => newBucket(partition, positions?.get(partitionKey(partition)) ?? null));
    const before = from && read === "fill" ? from.shown : [];
    const { found, stoppedAt } = await walkMatches(
      buckets,
      { ...walk, deps: namedOnly(deps, keys) },
      {
        direction: "desc",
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
        .filter(hasRest)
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
  let ahead: Awaited<ReturnType<typeof walkAhead>> = { found: [], nextPositions: [] };
  if (input.upcomingLimit && partitions.length > 0) {
    if (allKeys === undefined) {
      allKeys = from?.walks ? null : await search.matchingKeys(partitions);
    }
    const room = normalizeLimit(input.upcomingLimit);
    ahead = await walkAhead(partitions, { keys: allKeys, positions: null, room }, walk, search);
  }
  const upcomingCursor = await buildUpcomingNextCursor(
    { hasMore: ahead.nextPositions.length > 0, nextPositions: ahead.nextPositions },
    { nowCeiling, placementMode, snapshotAt, snapshotSeq },
    deps
  );
  const upcoming = ahead.found;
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
    ...(input.upcomingLimit && ahead.nextPositions.length === 0 && { upcoming_total: upcoming.length }),
    words_incomplete: screen.incomplete,
  };
}

async function saveCursor(cursor: WordSearchCursor, deps: ExploreTimelineDependencies): Promise<string> {
  const blob = Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  return deps.saveCursorBlob ? await deps.saveCursorBlob(blob) : blob;
}

/** A later page of the upcoming records that contain the words, from where the cursor stands. */
export async function executeWordSearchUpcoming(
  input: { readonly limit?: number | null; readonly upcomingCursor: string },
  search: WordSearchDependencies
): ReturnType<typeof executeExploreUpcoming> {
  const { deps, placementMode } = await pinPlacementMode(search.timeline);
  const cursor = await loadUpcomingCursor(input.upcomingCursor, deps);
  requireCursorPlacement(cursor, placementMode);
  const { nowCeiling, snapshotAt, snapshotSeq } = cursor;
  // `isSearchable` also tells the storage side which fields of a partition hold words.
  const partitions = cursor.partitions.filter(search.isSearchable);
  const { found, nextPositions } = await walkAhead(
    partitions,
    {
      keys: partitions.length > 0 ? await search.matchingKeys(partitions) : null,
      positions: new Map(cursor.partitions.map((position) => [partitionKey(position), position])),
      room: normalizeLimit(input.limit),
    },
    { deps, nowCeiling, snapshotSeq },
    search
  );
  const nextCursor = await buildUpcomingNextCursor(
    { hasMore: nextPositions.length > 0, nextPositions },
    { nowCeiling, placementMode, snapshotAt, snapshotSeq },
    deps
  );
  return {
    object: "list",
    snapshot_at: snapshotAt,
    upcoming: (await deps.projectParentFacts?.(found, snapshotSeq)) ?? found,
    upcoming_has_more: nextCursor !== null,
    upcoming_next_cursor: nextCursor,
  };
}
