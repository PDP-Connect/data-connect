// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Legacy-upgrade preservation on Postgres, where the storage is the point:
 * instances, per-instance state, grants and records. The scenarios are the
 * ones in legacy-upgrade-preservation.test.ts (shared via
 * test/helpers/legacy-upgrade.ts), run against the Postgres adapters.
 *
 * Gated on the dedicated loopback test database (PDPP_TEST_POSTGRES_URL); when
 * it is absent each case registers as skipped.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import {
  assertBootReconcilesMissingInstall,
  assertUpdatePreservesOwnerRows,
  assertUpdateWithoutCatalogEntryCreatesNothing,
  postgresBackend,
} from "./helpers/legacy-upgrade.ts";
import { assertSlackPathPreservesOwnerData } from "./helpers/legacy-upgrade-slack.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const DATABASE_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const OWNER_TABLES = "TRUNCATE connectors, connector_instances, grants, records, connector_state CASCADE";
const SKIP = DATABASE_URL ? false : "dedicated PDPP_TEST_POSTGRES_URL unset";

async function withFreshPostgres(label: string, body: (dataDir: string, databaseUrl: string) => Promise<void>) {
  const databaseUrl = DATABASE_URL as string;
  const dir = mkdtempSync(join(tmpdir(), `pdpp-legacy-pg-${label}-`));
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  let bodyFailed = false;
  let bodyError: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    // The per-file database is dedicated to this file; start each case from empty owner tables.
    await postgresQuery(OWNER_TABLES);
    await body(join(dir, "data"), databaseUrl);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  } finally {
    // The test-database guard refuses a database that still holds records at admission.
    try {
      await postgresQuery(OWNER_TABLES);
    } catch (error) {
      const pgError = error as Error & { code?: string; detail?: string; hint?: string };
      cleanupErrors.push(
        new Error(
          `Postgres truncate failed (${pgError.code ?? "unknown"}): ${pgError.message}${pgError.detail ? `; ${pgError.detail}` : ""}${pgError.hint ? `; ${pgError.hint}` : ""}`,
          { cause: error }
        )
      );
      try {
        const { rows } = await postgresQuery<{
          pid: string;
          state: string | null;
          wait_event_type: string | null;
          wait_event: string | null;
          blocking_pids: string;
          query: string;
        }>(
          `SELECT pid::text AS pid, state, wait_event_type, wait_event,
                  pg_blocking_pids(pid)::text AS blocking_pids,
                  left(query, 500) AS query
             FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state <> 'idle'`
        );
        if (rows.length > 0) {
          cleanupErrors.push(new Error(`Active PostgreSQL sessions after truncate failure: ${JSON.stringify(rows)}`));
        }
      } catch (diagnosticError) {
        cleanupErrors.push(diagnosticError);
      }
    }
    try {
      await closePostgresStorage();
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      closeDb();
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      rmSync(dir, { force: true, recursive: true });
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length > 0) {
    const cleanupSummary = cleanupErrors
      .map((error) => error instanceof Error ? error.message : String(error))
      .join(" | ");
    throw new AggregateError(
      bodyFailed ? [bodyError, ...cleanupErrors] : cleanupErrors,
      `Postgres cleanup failed for ${label}: ${cleanupSummary}`
    );
  }
  if (bodyFailed) {
    throw bodyError;
  }
}

test("Postgres: /update over HTTP on a legacy-registered github changes only the manifest and manifest_generation", {
  skip: SKIP,
}, async () => {
  await withFreshPostgres("update", (dataDir, databaseUrl) =>
    assertUpdatePreservesOwnerRows(postgresBackend, dataDir, databaseUrl)
  );
});

test("Postgres: /update with a key that has no catalog entry fails and creates no rows", {
  skip: SKIP,
}, async () => {
  await withFreshPostgres("update-missing", (dataDir, databaseUrl) =>
    assertUpdateWithoutCatalogEntryCreatesNothing(postgresBackend, dataDir, databaseUrl)
  );
});

test("Postgres: registering slack 0.7.1 over a c82718d4 slack 0.6.0 registration keeps ids, streams, state, old records and grant rows", {
  skip: SKIP,
}, async () => {
  await withFreshPostgres("slack", (_dataDir, databaseUrl) =>
    assertSlackPathPreservesOwnerData(postgresBackend, databaseUrl)
  );
});

test("Postgres: a configured legacy connection gets the pinned catalog install on restart", { skip: SKIP }, async () => {
  await withFreshPostgres("boot-reconcile", (dataDir, databaseUrl) =>
    assertBootReconcilesMissingInstall(postgresBackend, dataDir, databaseUrl)
  );
});
