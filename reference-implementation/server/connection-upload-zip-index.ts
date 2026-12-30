// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const INDEX_FILE = "zip-paths.sqlite";

export interface ZipPathIndex {
  /** Remember a path by its key. Returns false when the key is already there. */
  add(key: string, path: string, directory: boolean): boolean;
  /** All paths, in the order of their keys. */
  sorted(): Iterable<{ path: string; directory: boolean }>;
}

export async function clearZipPathIndex(directory: string): Promise<void> {
  await rm(join(directory, INDEX_FILE), { force: true });
  await rm(join(directory, INDEX_FILE + "-journal"), { force: true });
}

/** Sort a ZIP's paths in a throw-away file beside the upload, so that memory
 * does not grow with the number of entries. The database handle stays in this
 * module: callers can only add and read paths. */
export async function withZipPathIndex<T>(directory: string, operation: (index: ZipPathIndex) => Promise<T>): Promise<T> {
  await clearZipPathIndex(directory);
  const file = new DatabaseSync(join(directory, INDEX_FILE));
  try {
    file.exec("PRAGMA cache_size=-2048; PRAGMA journal_mode=OFF; CREATE TABLE paths (key BLOB PRIMARY KEY, path TEXT NOT NULL, directory INTEGER NOT NULL) WITHOUT ROWID; BEGIN");
    const insert = file.prepare("INSERT OR IGNORE INTO paths VALUES (?, ?, ?)");
    return await operation({
      add: (key, path, isDirectory) => insert.run(Buffer.from(key), path, Number(isDirectory)).changes > 0,
      *sorted() {
        for (const row of file.prepare("SELECT path, directory FROM paths ORDER BY key").iterate()) {
          yield { path: String(row.path), directory: row.directory === 1 };
        }
      },
    });
  } finally {
    try { file.close(); }
    finally { await clearZipPathIndex(directory); }
  }
}
