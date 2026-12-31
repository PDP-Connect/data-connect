// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { load as loadSqliteVec } from "sqlite-vec";
import { SqliteDriver } from "../../server/sqlite-driver.ts";
import { registerSqliteFunctions, type SqliteFunctionHost } from "../../server/sqlite-functions.ts";
import type { RawValue } from "./transformers.ts";

const DATABASE_ENCRYPTION_KEY_ENV = "PDPP_DATABASE_ENCRYPTION_KEY";
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");

/** A cipher-enabled SQLite database handle. */
interface DatabaseHandle {
  close: () => void;
  function: SqliteFunctionHost["function"];
  key: (key: Buffer) => number;
  loadExtension: (path: string) => void;
  pragma: (source: string) => unknown;
  prepare: (sql: string) => {
    all: () => unknown[];
    get: () => unknown;
    iterate: () => IterableIterator<Record<string, RawValue>>;
    run: (...values: unknown[]) => { changes: number | bigint };
    safeIntegers: (enabled: boolean) => { iterate: () => IterableIterator<Record<string, RawValue>> };
  };
}
type DatabaseConstructor = new (path: string, options: { fileMustExist: boolean; readonly: boolean }) => DatabaseHandle;
const Database = SqliteDriver as unknown as DatabaseConstructor;

function hasPlaintextSqliteHeader(filepath: string): boolean {
  const descriptor = openSync(filepath, "r");
  const header = Buffer.alloc(SQLITE_HEADER.length);
  try {
    return readSync(descriptor, header, 0, header.length, 0) === header.length && header.equals(SQLITE_HEADER);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Opens a handle to an existing SQLite database: read-only unless `writable` is set. Either way it never creates the
 * file and never builds or migrates a schema, so a caller that writes must check for what it needs first.
 * Accepts "sqlite:///abs/path", "sqlite://./relative", or a plain file path.
 * Attempts to load sqlite-vec extension (read-only opens only); if it fails, vecLoaded is set to false.
 * @param url - SQLite URL or file path
 * @param options - `writable` opens read-write (a short busy timeout is set so a running server's writes are waited for).
 *   `requireTable` (with `writable`) is checked on a read-only handle first: when the table is missing this throws without
 *   a read-write handle ever having been opened, so a file that cannot be written usefully is not touched.
 * @returns
 */
export function openSqliteSource(url: string, options: { requireTable?: string; writable?: boolean } = {}): {
  handle: DatabaseHandle;
  filepath: string;
  vecLoaded: boolean;
  close: () => void;
} {
  let filepath: string;

  if (url.startsWith("sqlite://")) {
    const urlPart = url.slice("sqlite://".length);
    if (urlPart.startsWith("/")) {
      // sqlite:///absolute/path
      filepath = urlPart;
    } else {
      // sqlite://./relative or sqlite://../relative
      filepath = resolve(urlPart);
    }
  } else {
    // Plain file path
    filepath = isAbsolute(url) ? url : resolve(url);
  }

  const encryptionKey = process.env[DATABASE_ENCRYPTION_KEY_ENV]?.trim() || null;
  const encrypted = !hasPlaintextSqliteHeader(filepath);
  if (encrypted && !encryptionKey) {
    throw new Error(
      `The SQLite source at ${filepath} is encrypted, but ${DATABASE_ENCRYPTION_KEY_ENV} is missing.`
    );
  }

  const open = (readonly: boolean): DatabaseHandle => {
    const opened = new Database(filepath, { fileMustExist: true, readonly });
    if (encrypted && encryptionKey) {
      opened.key(Buffer.from(encryptionKey, "utf8"));
      try {
        opened.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get();
      } catch (error) {
        opened.close();
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Could not open the encrypted SQLite source at ${filepath} with ${DATABASE_ENCRYPTION_KEY_ENV}. ` +
            "Restore the database key and retry. " +
            detail,
          { cause: error }
        );
      }
    }
    // As on the server's own connection: what a writer deletes does not stay readable in free pages.
    if (!readonly) {
      opened.pragma("secure_delete = ON");
      // An index on the records can call these: without them each write fails.
      registerSqliteFunctions(opened);
    }
    return opened;
  };
  if (options.writable && options.requireTable) {
    const probe = open(true);
    try {
      const present = probe.prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '${options.requireTable.replaceAll("'", "''")}'`).all().length > 0;
      if (!present) {
        throw new Error(
          `${options.requireTable} does not exist in the database at ${filepath}; start the server once so it creates the table, then rerun. Nothing was opened for writing.`
        );
      }
    } finally {
      probe.close();
    }
  }
  const handle = open(!options.writable);

  let vecLoaded = false;
  try {
    loadSqliteVec(handle);
    vecLoaded = true;
  } catch {
    // Extension not available; virtual tables may be unreadable
    // but non-virtual table migration should still work
  }

  return {
    close() {
      handle.close();
    },
    filepath,
    handle,
    vecLoaded,
  };
}

/**
 * Checks if a SQLite database is currently locked by a writer.
 * Inspects .sqlite-wal and .sqlite-shm files.
 * @param filepath - Path to SQLite database file
 * @returns
 */
export function checkSqliteNotLocked(filepath: string): { locked: boolean; reason?: string } {
  const walPath = `${filepath}-wal`;
  const shmPath = `${filepath}-shm`;

  try {
    const walStat = statSync(walPath);
    if (walStat.size > 0) {
      return { locked: true, reason: "WAL file is non-empty" };
    }
  } catch {
    // WAL file doesn't exist, not locked
  }

  try {
    const shmStat = statSync(shmPath);
    if (shmStat.size > 0) {
      return { locked: true, reason: "SHM file is non-empty" };
    }
  } catch {
    // SHM file doesn't exist, not locked
  }

  return { locked: false };
}

/**
 * Synchronously counts total rows in a table.
 * @param handle - Database handle
 * @param tableName - Table name
 * @returns
 */
export function countRows(handle: DatabaseHandle, tableName: string): number {
  const identifier = `"${tableName.replaceAll('"', '""')}"`;
  const stmt = handle.prepare(`SELECT COUNT(*) as cnt FROM ${identifier}`);
  const result = stmt.get() as { cnt?: number } | undefined;
  if (typeof result?.cnt !== "number" || !Number.isSafeInteger(result.cnt) || result.cnt < 0) {
    throw new Error("Unknown source table row count");
  }
  return result.cnt;
}

/**
 * Attempts to count rows in a table, wrapping errors gracefully.
 * Useful for virtual tables that may fail even after loading vec0.
 * @param handle - Database handle
 * @param tableName - Table name
 * @returns
 */
export function tryQueryRowCount(
  handle: DatabaseHandle,
  tableName: string
): { ok: true; count: number } | { ok: false; reason: string } {
  try {
    const count = countRows(handle, tableName);
    return { count, ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/** A batch ends early at this many bytes of text and binary values, so that large values do not add up in memory. */
const MAX_BATCH_BYTES = 8 * 1024 * 1024;

function rowBytes(row: Record<string, RawValue>): number {
  let bytes = 0;
  for (const value of Object.values(row)) {
    if (typeof value === "string" || Buffer.isBuffer(value)) {
      bytes += value.length;
    }
  }
  return bytes;
}

/**
 * Generator that yields successive arrays of row objects from a table. Whole numbers arrive as BigInt: as JavaScript
 * numbers those above 2^53 would be rounded.
 * @param handle - Database handle
 * @param tableName - Table name
 * @param batchSize - Rows per yielded array (default 500)
 * @yields
 */
export function* streamRows(
  handle: DatabaseHandle,
  tableName: string,
  batchSize = 500
): Generator<Record<string, RawValue>[]> {
  const stmt = handle.prepare(`SELECT * FROM \`${tableName}\``);
  const iterator = stmt.safeIntegers(true).iterate();

  let batch: Record<string, RawValue>[] = [];
  let bytes = 0;
  for (const row of iterator) {
    // The SQLite marker for a file stored in pieces is NULL in PostgreSQL's bytea column.
    if (tableName === "blobs" && row.data === -1n) row.data = null;
    batch.push(row);
    bytes += rowBytes(row);
    if (batch.length >= batchSize || bytes >= MAX_BATCH_BYTES) {
      yield batch;
      batch = [];
      bytes = 0;
    }
  }

  if (batch.length > 0) {
    yield batch;
  }
}

/**
 * Returns the set of table names in the database.
 * @param handle - Database handle
 * @returns
 */
export function listSourceTables(handle: DatabaseHandle): Set<string> {
  const stmt = handle.prepare("SELECT name FROM sqlite_master WHERE type='table'");
  const rows = stmt.all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/** The highest number SQLite has given out in each AUTOINCREMENT table, also when that row is deleted since. */
export function readGivenOutIds(handle: DatabaseHandle): Map<string, bigint> {
  if (!listSourceTables(handle).has("sqlite_sequence")) {
    return new Map();
  }
  const rows = handle.prepare("SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence").all() as {
    name: string;
    seq: string | null;
  }[];
  return new Map(rows.map(({ name, seq }) => [name, BigInt(seq ?? 0)]));
}

/** SQLite's own table-kind catalog, including real virtual-table shadows. */
export function listSourceTableKinds(handle: DatabaseHandle): Map<string, string> {
  const rows = handle.prepare("PRAGMA main.table_list").all() as Array<{ name: string; type: string }>;
  return new Map(rows.map((row) => [row.name, row.type]));
}

/**
 * Returns column metadata for a table.
 * @param handle - Database handle
 * @param tableName - Table name
 * @returns
 */
export function describeSourceColumns(
  handle: DatabaseHandle,
  tableName: string
): Array<{
  name: string;
  type: string;
  notnull: number;
  pk: number;
  dflt_value: unknown;
}> {
  const stmt = handle.prepare(`PRAGMA table_info(\`${tableName}\`)`);
  return stmt.all() as Array<{
    name: string;
    type: string;
    notnull: number;
    pk: number;
    dflt_value: unknown;
  }>;
}
