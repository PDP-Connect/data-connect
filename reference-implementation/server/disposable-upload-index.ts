// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const INDEX_FILE = "zip-paths.sqlite";

export async function clearConnectionUploadZipIndex(directory: string): Promise<void> {
  await rm(join(directory, INDEX_FILE), { force: true });
  await rm(join(directory, INDEX_FILE + "-journal"), { force: true });
}

/** Open a disposable ZIP validation index on the upload's filesystem. */
export async function withDisposableUploadIndex<T>(directory: string, operation: (index: DatabaseSync) => Promise<T>): Promise<T> {
  await clearConnectionUploadZipIndex(directory);
  const index = new DatabaseSync(join(directory, INDEX_FILE));
  try {
    return await operation(index);
  } finally {
    try { index.close(); }
    finally { await clearConnectionUploadZipIndex(directory); }
  }
}
