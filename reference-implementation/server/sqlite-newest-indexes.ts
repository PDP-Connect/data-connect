// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { SystemScope } from "./person-scope.ts";
import { nonNullSchemaTypes } from "./record-filters.ts";
import { sqliteRecordJsonTextExpression } from "./relation-key-index-declarations.ts";
import { SORT_INSTANT_FUNCTION } from "./sqlite-functions.ts";
import { SQLITE_INLINE_BUILD_MAX_ROWS, SQLITE_START_BUILD_MAX_ROW_INDEXES } from "./sqlite-relation-key-indexes.ts";

/**
 * The newest entries of a very long list, on SQLite.
 *
 * An app reads a list in the order of the date its manifest names as `cursor_field`. No index held that order, so each
 * page read, parsed and sorted every record of the list: a second for 230,000 messages, with every other request
 * waiting. The installed connectors use some 36 different date fields, and an index for each would slow down every
 * save, so only a long list gets an index, and the index holds that list alone: its connection and its name stand in
 * the definition.
 *
 * They are built and dropped at start-up, before the server listens, for the reason given in
 * sqlite-relation-key-indexes.ts. A list that becomes long while the app runs gets its index at the next start. Reads
 * work without one, only slower.
 *
 * SQLite computes the key on every write to the list and keeps the result in the file, so a writer must know the
 * function (sqlite-functions.ts) and its results may never change.
 */

/** A list gets its index from this many live records on, */
export const NEWEST_INDEX_MIN_RECORDS = 20_000;
/** and keeps it down to this many, so that a list near the line is not built and dropped in turns. */
export const NEWEST_INDEX_KEEP_RECORDS = 10_000;

interface ManifestStream {
  cursor_field?: string;
  name?: string;
  schema?: { properties?: Record<string, { format?: string; type?: string | string[] }> };
}

const NAME_PREFIX = "idx_records_newest_";

export interface NewestIndexDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown };
}

export interface NewestList {
  readonly connectorInstanceId: string;
  readonly field: string;
  readonly stream: string;
}

/** A piece of text as SQL. Only the definition of these indexes and the reads that use them hold values as text. */
function sqlText(value: string): string {
  if (value.includes("\0")) {
    throw new TypeError("a NUL character cannot be written into a statement");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/** Whether the stream's cursor_field holds dates or date-times, which sort as the day or instant they name. */
export function cursorFieldIsInstant(manifestStream: ManifestStream | null | undefined): boolean {
  const field = manifestStream?.cursor_field;
  const schema = typeof field === "string" && field ? manifestStream?.schema?.properties?.[field] : null;
  if (!schema || (schema.format !== "date" && schema.format !== "date-time")) {
    return false;
  }
  const types = nonNullSchemaTypes(schema);
  return types.size === 1 && types.has("string");
}

/** The sort position of a record in a list ordered by the date in `field`. */
export function sortInstantSql(field: string): string {
  return `${SORT_INSTANT_FUNCTION}(${sqliteRecordJsonTextExpression(field)})`;
}

/** The list's live records. SQLite uses the index only for a statement with these very words. */
export function newestListSql({ connectorInstanceId, stream }: NewestList): string {
  return `connector_instance_id = ${sqlText(connectorInstanceId)} AND stream = ${sqlText(stream)} AND deleted = 0`;
}

function connectionPart(connectorInstanceId: string): string {
  return `${NAME_PREFIX}${createHash("sha256").update(connectorInstanceId).digest("hex").slice(0, 16)}_`;
}

/** The first half names the connection, so that its indexes can go with it; the second the list and the field. */
export function newestIndexName({ connectorInstanceId, field, stream }: NewestList): string {
  const list = createHash("sha256").update(JSON.stringify([stream, field, SORT_INSTANT_FUNCTION])).digest("hex");
  return `${connectionPart(connectorInstanceId)}${list.slice(0, 16)}`;
}

export function createNewestIndexSql(list: NewestList): string {
  return `CREATE INDEX ${newestIndexName(list)} ON records (${sortInstantSql(list.field)}) WHERE ${newestListSql(list)}`;
}

function indexNames(db: NewestIndexDatabase, prefix: string): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'records' AND substr(name, 1, ?) = ?")
    .all(prefix.length, prefix) as { name: string }[];
  return rows.map((row) => row.name);
}

/** The name of the list's index, when the file has it. */
export function findNewestIndex(db: NewestIndexDatabase, list: NewestList): string | null {
  const name = newestIndexName(list);
  return db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) ? name : null;
}

/** SQLite could not use the index: it is gone, or it does not fit the statement. The page is then read without it. */
export function isUnusableIndexError(error: unknown): boolean {
  return error instanceof Error && /no such index|no query solution/iu.test(error.message);
}

/** Drops the indexes of a connection that is deleted: their definitions hold its id. */
export function dropNewestIndexesOfConnection(db: NewestIndexDatabase, connectorInstanceId: string): void {
  for (const name of indexNames(db, connectionPart(connectorInstanceId))) {
    db.exec(`DROP INDEX IF EXISTS ${name}`);
  }
}

/** Every connection's lists that an app reads by date. */
function listsByDate(db: NewestIndexDatabase, scope: SystemScope): NewestList[] {
  if (scope.kind !== "system") {
    throw new TypeError("listing every person's connections needs an install-wide scope");
  }
  const rows = db
    .prepare(
      `SELECT instance.connector_instance_id AS id, registered.manifest
         FROM connector_instances AS instance JOIN connectors AS registered ON registered.connector_id = instance.connector_id
        ORDER BY instance.connector_instance_id`
    )
    .all() as { id: string; manifest: string }[];
  const lists: NewestList[] = [];
  for (const { id, manifest } of rows) {
    let streams: unknown;
    try {
      streams = (JSON.parse(manifest) as { streams?: unknown } | null)?.streams;
    } catch {
      continue;
    }
    for (const stream of (Array.isArray(streams) ? streams : []) as (ManifestStream | null)[]) {
      if (typeof stream?.name === "string" && typeof stream.cursor_field === "string" && cursorFieldIsInstant(stream)) {
        lists.push({ connectorInstanceId: id, field: stream.cursor_field, stream: stream.name });
      }
    }
  }
  return lists;
}

export interface NewestIndexOutcome {
  built: string[];
  dropped: string[];
}

/**
 * Brings the indexes in line with the lists. Call before the server listens: a build holds the write lock. It goes
 * through every person's lists, so its caller declares the work install-wide.
 */
export function settleNewestIndexes(
  db: NewestIndexDatabase,
  scope: SystemScope,
  {
    keepRecords = NEWEST_INDEX_KEEP_RECORDS,
    log,
    maxRowIndexes = SQLITE_START_BUILD_MAX_ROW_INDEXES,
    minRecords = NEWEST_INDEX_MIN_RECORDS,
    preparing,
  }: {
    keepRecords?: number;
    log: (message: string) => void;
    maxRowIndexes?: number;
    minRecords?: number;
    /** Told when a build long enough to notice begins and ends, so Starting can say why it is long. */
    preparing?: { start(): void; stop(): void };
  }
): NewestIndexOutcome {
  const existing = new Set(indexNames(db, NAME_PREFIX));
  const nth = db.prepare("SELECT 1 AS found FROM records WHERE connector_instance_id = ? AND stream = ? AND deleted = 0 LIMIT 1 OFFSET ?");
  const holds = (list: NewestList, records: number) =>
    nth.get(list.connectorInstanceId, list.stream, Math.max(0, records - 1)) !== undefined;
  const keep = new Set<string>();
  const missing: NewestList[] = [];
  for (const list of listsByDate(db, scope)) {
    const name = newestIndexName(list);
    if (existing.has(name)) {
      if (holds(list, keepRecords)) keep.add(name);
    } else if (holds(list, minRecords)) {
      missing.push(list);
    }
  }
  const outcome: NewestIndexOutcome = { built: [], dropped: [] };
  for (const name of existing) {
    if (!keep.has(name)) {
      db.exec(`DROP INDEX IF EXISTS ${name}`);
      outcome.dropped.push(name);
    }
  }
  if (missing.length === 0) {
    return outcome;
  }
  // Each build is a pass over the whole table, whatever the list holds.
  const { n: rows } = db
    .prepare("SELECT count(*) AS n FROM (SELECT 1 FROM records LIMIT ?)")
    .get(Math.floor(maxRowIndexes / missing.length) + 1) as { n: number };
  if (rows * missing.length > maxRowIndexes) {
    log(`[PDPP] newest-entries indexes: ${missing.length} missing, and records has too many rows to build them at start-up. Reads work without them.`);
    return outcome;
  }
  const noticeable = rows * missing.length > SQLITE_INLINE_BUILD_MAX_ROWS;
  if (noticeable) preparing?.start();
  try {
    for (const list of missing) {
      const startedAt = Date.now();
      const name = newestIndexName(list);
      try {
        db.exec(createNewestIndexSql(list));
      } catch (err) {
        // One list that cannot have its index, such as one with a damaged record, must not cost the others theirs.
        log(`[PDPP] newest-entries indexes: could not build ${name}: ${err instanceof Error ? err.message : String(err)}. Reads of this list work without it.`);
        continue;
      }
      outcome.built.push(name);
      log(`[PDPP] newest-entries indexes: built ${name} in ${Date.now() - startedAt} ms.`);
    }
  } finally {
    if (noticeable) preparing?.stop();
  }
  return outcome;
}
