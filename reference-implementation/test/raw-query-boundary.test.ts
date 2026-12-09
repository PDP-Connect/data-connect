// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Ratchet: only store modules run SQL.
 *
 * A module outside server/stores/ that imports a raw query helper (the SQLite
 * handle, the PostgreSQL pool or query or transaction helpers, or the bounded
 * registry wrapper of lib/db.ts) is listed in fixtures/raw-query-importers.json.
 * A new import fails here: ask a store, which takes a person scope. A module
 * that stops importing one removes its line: regenerate the listing with
 *   node --import tsx test/helpers/raw-query-boundary.ts --write
 * and check that the diff only removes lines. When the listing is empty, only
 * stores can reach the database.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { BASELINE_PATH, scanImports, scanRawQueryImports } from "./helpers/raw-query-boundary.ts";

const baseline = (JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { rawQueryImports: Record<string, number> })
  .rawQueryImports;

test("no module outside the stores gains a raw query helper import", () => {
  const added = Object.keys(scanRawQueryImports()).filter((key) => !(key in baseline));
  assert.deepEqual(
    added,
    [],
    "a module outside server/stores/ imports a raw query helper: move the SQL into a store that takes a scope"
  );
});

test("the listing is exact: a module that stops importing a raw helper removes its line", () => {
  const current = scanRawQueryImports();
  const gone = Object.keys(baseline).filter((key) => !(key in current));
  assert.deepEqual(
    gone,
    [],
    "raw query imports shrank; lower fixtures/raw-query-importers.json with: node --import tsx test/helpers/raw-query-boundary.ts --write"
  );
});

test("the scan finds named, renamed, namespace, re-exported and dynamic imports, and skips stores and types", () => {
  const source = `import { getDb, closeDb } from "./db.ts";
    import { postgresQuery as q, type PgPool } from "./postgres-storage.ts";
    import * as wrapper from "../lib/db.ts";
    import type { DatabaseHandle } from "./db.ts";
    export { withPostgresTransaction } from "./postgres-storage.ts";
    const later = await import("./postgres-storage.ts");
    import { execDynamicSqlAcknowledged, execReturningMany, iterateDynamicSqlAcknowledged } from "../lib/db.ts";
    import { getPostgresBulkPool, getPostgresLockPool, postgresBulkQuery } from "./postgres-storage.ts";`;
  assert.deepEqual(Object.keys(scanImports("server/x.ts", source)).sort(), [
    "server/x.ts#lib/db.ts:*",
    "server/x.ts#lib/db.ts:execDynamicSqlAcknowledged",
    "server/x.ts#lib/db.ts:execReturningMany",
    "server/x.ts#lib/db.ts:iterateDynamicSqlAcknowledged",
    "server/x.ts#server/db.ts:getDb",
    "server/x.ts#server/postgres-storage.ts:getPostgresBulkPool",
    "server/x.ts#server/postgres-storage.ts:getPostgresLockPool",
    "server/x.ts#server/postgres-storage.ts:import()",
    "server/x.ts#server/postgres-storage.ts:postgresBulkQuery",
    "server/x.ts#server/postgres-storage.ts:postgresQuery",
    "server/x.ts#server/postgres-storage.ts:withPostgresTransaction",
  ]);
  assert.deepEqual(scanImports("server/stores/y-store.ts", source), {});
});
