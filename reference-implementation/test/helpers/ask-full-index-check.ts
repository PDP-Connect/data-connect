// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isPostgresStorageBackend, withPostgresTransaction } from "../../server/postgres-storage.ts";
import {
  markSearchIndexDirtyPostgres,
  markSearchIndexDirtySqlite,
} from "../../server/stores/search-index-dirty-store.ts";

/**
 * Makes the next pass over a stream read all its records, as a changed description does. Without it a pass reads
 * only what is above the saved position, so a test that changes entries or rows with its own SQL has to ask.
 */
export async function askFullIndexCheck(key: {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly stream: string;
}): Promise<void> {
  const now = new Date().toISOString();
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction((client) => markSearchIndexDirtyPostgres(client, key, now, true));
  } else {
    markSearchIndexDirtySqlite(key, now, true);
  }
}
