#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The storage-epoch restore step. Run it after restoring a database backup and
 * before the server serves requests.
 *
 * A restore can regress the run sequences the server issued, the run-order
 * marker and the coverage proof tables, so a restored proof could otherwise
 * read as current again. This step starts a new storage epoch for every
 * connection (server/stores/collection-revision-store.ts,
 * `beginStorageEpochAfterRestore`): no proof committed before it can be current
 * until a run issued after it commits a new one. It also increments the config
 * pointer's storage epoch, which is documented for the same event.
 *
 * A restore that skips this step is not detected. See
 * docs/261021-local-device-coverage-evidence.md, "Run order and commit order".
 *
 * Usage (from reference-implementation/):
 *   node --import tsx scripts/mark-storage-restored.ts --db <path to the SQLite database>
 *   PDPP_DATABASE_URL=<postgres url> node --import tsx scripts/mark-storage-restored.ts
 *
 * With `--db` the file must already be a DataConnect database. Opening one
 * (`initDb`) makes a missing file, and its folder, and builds the tables in
 * whatever SQLite file it is given, so a wrong path would otherwise succeed on
 * a new empty database and leave the restored one unmarked.
 */

import { statSync } from "node:fs";
import { closeDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { beginStorageEpochAfterRestore } from "../server/stores/collection-revision-store.ts";
import { declareOwnerOperation } from "../server/postgres-test-database-guard.ts";
import { SqliteDriver } from "../server/sqlite-driver.ts";
import {
  DATABASE_ENCRYPTION_KEY_ENV,
  hasPlaintextSqliteHeader,
  resolveDatabaseEncryptionKey,
} from "../server/sqlite-encryption.ts";

/** Throws unless `path` is a DataConnect database. Reads only: a file it refuses keeps its content. */
function requireDataConnectDatabase(path: string): void {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`There is no database file at ${path}. Nothing was changed. Check the path and the volume.`);
  }
  const plaintext = hasPlaintextSqliteHeader(path);
  const key = resolveDatabaseEncryptionKey();
  if (!(plaintext || key)) {
    throw new Error(
      `The file at ${path} is not a DataConnect database, or it is encrypted and ${DATABASE_ENCRYPTION_KEY_ENV} is not set. Nothing was changed.`
    );
  }
  let found: unknown;
  try {
    const options = { fileMustExist: true, readonly: true, timeout: 5000 };
    const raw = new SqliteDriver(path, options);
    try {
      if (key && !plaintext) {
        raw.key(Buffer.from(key, "utf8"));
      }
      found = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connector_instances'").get();
    } finally {
      raw.close();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const keyHint = plaintext ? "" : ` If it is encrypted, check ${DATABASE_ENCRYPTION_KEY_ENV}.`;
    throw new Error(`Could not read a DataConnect database at ${path}: ${reason}. Nothing was changed.${keyHint}`, {
      cause: error,
    });
  }
  if (!found) {
    throw new Error(`The file at ${path} is not a DataConnect database. Nothing was changed. Check the path and the volume.`);
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const databaseUrl = process.env.PDPP_DATABASE_URL;
  const dbFlag = argv.indexOf("--db");
  const dbPath = dbFlag >= 0 ? argv[dbFlag + 1] : undefined;
  if (!(databaseUrl || dbPath)) {
    throw new Error("Usage: mark-storage-restored.ts --db <sqlite path>, or set PDPP_DATABASE_URL for PostgreSQL");
  }
  if (databaseUrl) {
    initDb(":memory:");
    declareOwnerOperation("mark-storage-restored");
    await initPostgresStorage({ backend: "postgres", databaseUrl } as Parameters<typeof initPostgresStorage>[0]);
  } else if (dbPath) {
    requireDataConnectDatabase(dbPath);
    initDb(dbPath);
  }
  try {
    const { connections } = await beginStorageEpochAfterRestore(systemScope("begin a new storage epoch after a restore"));
    process.stdout.write(`storage epoch advanced for ${connections} connection(s)\n`);
    if (connections === 0) {
      process.stdout.write(
        "This database has no accounts or computers yet, so none had to be marked. If you had some, it is not the database you restored: check the path or the database address.\n"
      );
    }
  } finally {
    if (databaseUrl) {
      await closePostgresStorage();
    }
    closeDb();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
