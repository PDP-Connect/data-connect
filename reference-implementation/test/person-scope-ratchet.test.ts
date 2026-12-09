// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Ratchet: storage code must say whose data it touches.
 *
 * A store takes a `PersonScope` (or a `SystemScope` for install-wide work)
 * from server/person-scope.ts, never a raw subject id or a scope that may be
 * missing, and its SQL on a person's tables carries the person filter. Today's
 * exceptions are listed in fixtures/person-scope-ratchet.json, by file and
 * function (see helpers/person-scope-guard.ts for what counts). A new
 * exception, or one more in the same function, fails here. Converting a store
 * removes its lines: regenerate the listing with
 *   node --import tsx test/helpers/person-scope-guard.ts --write
 * and check that the diff only removes lines.
 *
 * The table classification the scan uses (server/person-scope-tables.ts) is
 * checked against the live SQLite schema here, and against the live PostgreSQL
 * schema when the PostgreSQL profile runs.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  BY_CONNECTION,
  BY_OTHER_KEY,
  BY_OWNER_COLUMN,
  INSTALL_WIDE,
  NEEDS_OWNER_PATH,
  RETIRED,
} from "../server/person-scope-tables.ts";
import {
  BASELINE_PATH,
  type PersonScopeListing,
  registryKey,
  scanPersonScope,
  scanRegistryUses,
  scanTypeScript,
  totals,
  unfilteredPersonalTables,
} from "./helpers/person-scope-guard.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as PersonScopeListing;

function grown(current: Record<string, number>, allowed: Record<string, number>): string[] {
  return Object.entries(current)
    .filter(([key, count]) => count > (allowed[key] ?? 0))
    .map(([key, count]) => `${key}: ${allowed[key] ?? 0} -> ${count}`);
}

test("no store gains a raw subject id, an optional scope, unscoped personal SQL or a new scope maker", () => {
  const current = scanPersonScope();
  for (const category of ["rawSubjectParameters", "unscopedPersonalSql", "scopeMakers", "serverWorkOwnerScopes"] as const) {
    assert.deepEqual(
      grown(current[category], baseline[category]),
      [],
      `${category} grew. Take a PersonScope from server/person-scope.ts (or a SystemScope for install-wide work) and filter by it; a new scope maker needs review`
    );
  }
});

test("the listing is exact: a converted store removes its lines", () => {
  const current = scanPersonScope();
  for (const category of ["rawSubjectParameters", "unscopedPersonalSql", "scopeMakers", "serverWorkOwnerScopes"] as const) {
    const shrunk = Object.entries(baseline[category])
      .filter(([key, count]) => (current[category][key] ?? 0) < count)
      .map(([key, count]) => `${key}: ${count} -> ${current[category][key] ?? 0}`);
    assert.deepEqual(
      shrunk,
      [],
      `${category} shrank; lower fixtures/person-scope-ratchet.json with: node --import tsx test/helpers/person-scope-guard.ts --write`
    );
  }
  assert.ok(totals(current).unscopedPersonalSql > 0, "the scan found no personal SQL at all: it is broken");
});

test("the scan finds a raw subject id, a destructured one, an inline one and an optional scope", () => {
  const listing = scanTypeScript(
    "server/x.ts",
    `export function a(subjectId: string) { return subjectId; }
     export function b({ ownerSubjectId }: { ownerSubjectId: string | null }) { return ownerSubjectId; }
     export const c = (input: { owner_subject_id?: string }) => input;
     export function d(scope?: PersonScope) { return scope; }
     export function e(scope: PersonScope | undefined) { return scope; }
     export function fine(scope: PersonScope, connectorInstanceId: string) { return [scope, connectorInstanceId]; }`
  );
  assert.deepEqual(listing.rawSubjectParameters, {
    "server/x.ts#a": 1,
    "server/x.ts#b": 1,
    "server/x.ts#c": 1,
    "server/x.ts#d": 1,
    "server/x.ts#e": 1,
  });
});

test("the scan reports personal SQL with no person filter, and accepts the three ways to scope it", () => {
  const listing = scanTypeScript(
    "server/x.ts",
    `function unscoped(id: string) { return db.prepare("SELECT * FROM records WHERE connector_instance_id = ?").all(id); }
     function joined(scope: PersonScope) {
       return db.prepare(\`SELECT r.* FROM records r JOIN connector_instances c USING (connector_instance_id) WHERE c.owner_subject_id = ?\`).all(scope.personId);
     }
     function owned(scope: PersonScope) { return db.prepare("SELECT * FROM grants WHERE subject_id = ?").all(scope.personId); }
     function where(scope: PersonScope, parts: string[]) {
       parts.push(sqlitePersonConnectionFilter(scope).sql);
     }
     function helped(scope: PersonScope) {
       const parts: string[] = [];
       where(scope, parts);
       return db.prepare(\`SELECT COUNT(*) FROM records WHERE \${parts.join(" AND ")}\`).get();
     }
     function sweep(scope: SystemScope) { return db.prepare("DELETE FROM run_history WHERE started_at < ?").run(scope.purpose); }
     const fragment = "NOT EXISTS (SELECT 1 FROM connector_instances AS c WHERE c.connector_instance_id = records.connector_instance_id)";
     function ownerless() { return db.prepare("SELECT * FROM grants WHERE grant_id = ?").get(); }`
  );
  assert.deepEqual(listing.unscopedPersonalSql, {
    "server/x.ts#ownerless": 1,
    "server/x.ts#unscoped": 1,
  });
  assert.deepEqual(unfilteredPersonalTables("CREATE TABLE IF NOT EXISTS records (id INTEGER)"), []);
  assert.deepEqual(unfilteredPersonalTables("INSERT INTO record_changes (connector_instance_id) VALUES (?)"), [
    "record_changes",
  ]);
});

test("the scan lists every call of a scope maker", () => {
  const listing = scanTypeScript(
    "server/x.ts",
    `function route(req) { return read(personScopeFromOwnerSession(req, null)); }
     function job() { return sweep(systemScope("nightly sweep")); }
     function owner(row) { return personScopeForConnectionOwner(systemScope("scheduled syncs"), row.owner); }
     function mine(req) { return read(ownPersonScope(req)); }
     function queued(req) { detachFromRequest(() => repair()); }
     function viaNamespace() { return scopes.systemScope("nightly sweep"); }
     function passedOn() { const make = personScopeForConnectionOwner; return make; }`
  );
  assert.deepEqual(listing.scopeMakers, {
    "server/x.ts#job": 1,
    "server/x.ts#mine": 1,
    "server/x.ts#owner": 1,
    "server/x.ts#route": 1,
    "server/x.ts#viaNamespace": 1,
  });
  assert.deepEqual(listing.serverWorkOwnerScopes, {
    "server/x.ts#owner": 1,
    "server/x.ts#passedOn": 1,
    "server/x.ts#queued": 1,
  });
  const renamed = scanTypeScript(
    "server/y.ts",
    `import { personScopeForConnectionOwner as asOwner, systemScope } from "./person-scope.ts";
     export function sweep(row) { return asOwner(systemScope("scheduled syncs"), row.owner); }`
  );
  assert.deepEqual(renamed.serverWorkOwnerScopes, { "server/y.ts#(module)": 1 });
  assert.deepEqual(renamed.scopeMakers, { "server/y.ts#sweep": 1 });
});

test("a SystemScope in a union exempts no SQL", () => {
  const listing = scanTypeScript(
    "server/x.ts",
    `function either(scope: PersonScope | SystemScope) { return db.prepare("SELECT * FROM grants").all(); }
     function maybe(scope?: SystemScope) { return db.prepare("SELECT * FROM grants").all(); }
     function sweep(scope: SystemScope) {
       forEachOwner((owner: PersonScope) => db.prepare("SELECT * FROM grants").all());
       return db.prepare("SELECT * FROM grants").all();
     }`
  );
  assert.deepEqual(listing.unscopedPersonalSql, {
    "server/x.ts#either": 1,
    "server/x.ts#maybe": 1,
    "server/x.ts#sweep.forEachOwner(callback)": 1,
  });
});

test("a registry query leaves the listing only when every use is install-wide", () => {
  assert.equal(registryKey("server/queries/auth/grants/list-active.sql"), "authGrantsListActive");
  assert.equal(registryKey("server/queries/v2/web_push-list-2fa.sql"), "v2WebPushList2fa");
  for (const handedOn of [
    `import { referenceQueries as q } from "./queries/index.ts";`,
    `function pick() { return referenceQueries["grantsAll"]; }`,
    `const { grantsAll } = referenceQueries;`,
  ]) {
    assert.deepEqual(scanRegistryUses("server/x.ts", handedOn)["*"], { installWide: 0, other: 1 }, handedOn);
  }
  assert.deepEqual(
    scanRegistryUses(
      "server/x.ts",
      `function sweep(scope: SystemScope) { return getMany(referenceQueries.grantsAll, []); }
       function mine(scope: PersonScope) { return getMany(referenceQueries.grantsAll, []); }
       function viaKey(key: string) { return referenceQueries[key]; }`
    ),
    { "*": { installWide: 0, other: 1 }, grantsAll: { installWide: 1, other: 1 } }
  );

  const root = mkdtempSync(join(tmpdir(), "person-scope-registry-"));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  try {
    for (const directory of ["lib", "runtime"]) {
      mkdirSync(join(root, directory), { recursive: true });
    }
    write("server/queries/grants/sweep.sql", "SELECT * FROM grants");
    write("server/queries/grants/shared.sql", "SELECT * FROM grants");
    write("server/queries/grants/unused.sql", "SELECT * FROM grants");
    write(
      "server/store.ts",
      `export function sweep(scope: SystemScope) { return getMany(referenceQueries.grantsSweep, []); }
       export function both(scope: SystemScope) { return getMany(referenceQueries.grantsShared, []); }
       export function mine(scope: PersonScope) { return getMany(referenceQueries.grantsShared, []); }`
    );
    assert.deepEqual(scanPersonScope(root).unscopedPersonalSql, {
      "server/queries/grants/shared.sql#(file)": 1,
      "server/queries/grants/unused.sql#(file)": 1,
    });
    write("server/any.ts", "export function pick(key: string) { return referenceQueries[key]; }");
    assert.deepEqual(Object.keys(scanPersonScope(root).unscopedPersonalSql).sort(), [
      "server/queries/grants/shared.sql#(file)",
      "server/queries/grants/sweep.sql#(file)",
      "server/queries/grants/unused.sql#(file)",
    ]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("the detached binding batch proves only its exact SQLite registry call", () => {
  const key = "recordsDeleteDeleteUnboundBlobCandidates";
  const store = "server/stores/blob-reclamation-store.ts";
  const query = "server/queries/records/delete/delete-unbound-blob-candidates.sql";
  const source = readFileSync(join(import.meta.dirname, "..", store), "utf8");
  const sql = readFileSync(join(import.meta.dirname, "..", query), "utf8");
  const guarded = { detachedBindingBatch: 1, installWide: 0, other: 0 };
  assert.deepEqual(scanRegistryUses(store, source)[key], guarded);
  assert.deepEqual(scanRegistryUses("server/stores/copy.ts", source)[key], { installWide: 0, other: 1 });

  const root = mkdtempSync(join(tmpdir(), "person-scope-detached-blob-"));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const assertRejected = () =>
    assert.equal(scanPersonScope(root).unscopedPersonalSql[`${query}#(file)`], 1);
  try {
    for (const directory of ["lib", "runtime"]) {
      mkdirSync(join(root, directory), { recursive: true });
    }
    write(query, sql);
    write(store, source);
    const staticLookup = "type TerminalEventQuery = typeof referenceQueries.spineGetRunTerminalEvent;";
    write("lib/spine.ts", staticLookup);
    assert.equal(scanPersonScope(root).unscopedPersonalSql[`${query}#(file)`], undefined);

    // Runtime typeof of the whole registry must still void the exemption.
    write("lib/spine.ts", `${staticLookup}\nconst registryKind = typeof referenceQueries;`);
    assertRejected();
    write("lib/spine.ts", staticLookup);

    // Recognizing the private guarded occurrence must not bless another direct use.
    const adjacent = `${source}\nfunction unguarded() { exec(referenceQueries.${key}, ["[]"]); }\n`;
    assert.deepEqual(scanRegistryUses(store, adjacent)[key], { ...guarded, other: 1 });
    write(store, adjacent);
    assertRejected();

    // Even an extra occurrence in the same private function invalidates its shape.
    const duplicate = source.replace(
      `  exec(referenceQueries.${key},`,
      `  exec(referenceQueries.${key}, ["[]"]);\n  exec(referenceQueries.${key},`
    );
    assert.notEqual(duplicate, source);
    assert.deepEqual(scanRegistryUses(store, duplicate)[key], { installWide: 0, other: 2 });
    write(store, duplicate);
    assertRejected();

    // This query is not available through the general install-wide query rule.
    write(store, source);
    write("server/extra.ts", `function sweep(scope: SystemScope) { exec(referenceQueries.${key}, ["[]"]); }`);
    assertRejected();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

const CLASSES = {
  BY_CONNECTION,
  BY_OTHER_KEY,
  BY_OWNER_COLUMN,
  INSTALL_WIDE,
  NEEDS_OWNER_PATH,
  RETIRED,
};

test("each table is in exactly one class", () => {
  const seen = new Map<string, string[]>();
  for (const [name, tables] of Object.entries(CLASSES)) {
    for (const table of Object.keys(tables)) {
      seen.set(table, [...(seen.get(table) ?? []), name]);
    }
  }
  assert.deepEqual(
    [...seen].filter(([, classes]) => classes.length > 1),
    []
  );
});

function classificationGaps(columnsByTable: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const gaps: string[] = [];
  for (const [table, columns] of columnsByTable) {
    // The test runner's own bookkeeping table on a template clone (scripts/postgres-test-template.ts).
    if (table.startsWith("pdpp_test_")) {
      continue;
    }
    const classes = Object.entries(CLASSES).filter(([, tables]) => table in tables);
    if (classes.length === 0) {
      gaps.push(`${table}: not classified in server/person-scope-tables.ts`);
    }
    const ownerColumn = BY_OWNER_COLUMN[table];
    if (ownerColumn && !columns.has(ownerColumn)) {
      gaps.push(`${table}: has no ${ownerColumn} column`);
    }
    const connectionColumn = BY_CONNECTION[table];
    if (connectionColumn && !columns.has(connectionColumn)) {
      gaps.push(`${table}: has no ${connectionColumn} column`);
    }
  }
  return gaps;
}

test("the classification matches the SQLite schema", () => {
  initDb(":memory:");
  try {
    const db = getDb();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    const columnsByTable = new Map(
      tables.map(({ name }) => [
        name,
        new Set(
          (
            db.prepare(`PRAGMA table_info("${name}")`).all() as {
              name: string;
            }[]
          ).map((column) => column.name)
        ),
      ])
    );
    assert.ok(columnsByTable.has("records") && columnsByTable.has("connector_instances"));
    assert.deepEqual(classificationGaps(columnsByTable), []);
  } finally {
    closeDb();
  }
});

test("the classification matches the PostgreSQL schema", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is unset",
}, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL,
      databaseName: "person_scope_tables",
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const result = await postgresQuery<{
        table_name: string;
        column_name: string;
      }>(
        `SELECT c.table_name, c.column_name
             FROM information_schema.columns AS c
             JOIN information_schema.tables AS t USING (table_schema, table_name)
            WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'`,
        []
      );
      const columnsByTable = new Map<string, Set<string>>();
      for (const row of result.rows) {
        columnsByTable.set(row.table_name, (columnsByTable.get(row.table_name) ?? new Set()).add(row.column_name));
      }
      assert.ok(columnsByTable.has("records") && columnsByTable.has("connector_instances"));
      assert.deepEqual(classificationGaps(columnsByTable), []);
    }
  );
});
