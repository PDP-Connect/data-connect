// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Every table and every upgrade record has a decided way through the move from SQLite to PostgreSQL. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LEDGER_TREATMENTS, ledgerRefusals, type SourceLedgerRow } from "../scripts/migrate-storage/ledger-rule.ts";
import { DERIVED_TABLES, isSynthesizedColumn, TABLES } from "../scripts/migrate-storage/schema.ts";
import { leavesRowsBehind, TABLE_TREATMENTS } from "../scripts/migrate-storage/table-treatment.ts";
import { buildRowTransformer } from "../scripts/migrate-storage/transformers.ts";
import { BACKUP_TABLE_INVENTORY, SQLITE_POSTGRES_ONLY_STORAGE_TABLES } from "../server/backup-table-policy.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";

const SERVER = join(import.meta.dirname, "../server");
const CLI = join(import.meta.dirname, "../scripts/migrate-storage/cli.ts");
const treated = (treatment: string) =>
  Object.entries(TABLE_TREATMENTS).filter(([, value]) => value === treatment).map(([name]) => name).sort();

test("every table of the backup list has exactly one treatment, and a new one without a line fails here", () => {
  assert.deepEqual(Object.keys(TABLE_TREATMENTS).sort(), Object.keys(BACKUP_TABLE_INVENTORY).sort());
  assert.equal(leavesRowsBehind("a_table_nobody_knows"), true);
  assert.equal(leavesRowsBehind("toString"), true);
});

test("a treatment says what the command does", () => {
  const moved = TABLES.filter((table) => !table.skipMigration);
  assert.deepEqual([...treated("copied"), ...treated("converted")].sort(), [...moved.map((t) => t.name), "storage_migration_ledger"].sort());
  const changed = moved.filter(
    (table) =>
      table.name === "spine_events" ||
      table.columns.some((c) => c.jsonb || c.boolean || c.timestamp || isSynthesizedColumn(table.name, c.name))
  );
  // The text lacks columns that ALTER TABLE added, so a table it shows as changed must be named, not the other way round.
  for (const table of changed) assert.equal(TABLE_TREATMENTS[table.name], "converted", table.name);
  assert.deepEqual(treated("built again"), [...DERIVED_TABLES, "semantic_search_rowid"].sort());
  assert.deepEqual(treated("not moved"), [...SQLITE_POSTGRES_ONLY_STORAGE_TABLES].sort());
});

test("a comment in a CREATE TABLE is not read as a column", () => {
  for (const table of TABLES) {
    for (const column of table.columns) assert.match(column.name, /^[a-z][a-z0-9_]*$/, table.name);
  }
});

function serverFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? serverFiles(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []
  );
}

test("every upgrade that the server records has a rule", () => {
  const ids = new Set<string>();
  for (const file of serverFiles(SERVER)) {
    const source = readFileSync(file, "utf8");
    if (!/storage_migration_ledger|MIGRATION_ID/.test(source)) continue;
    for (const [, id] of source.matchAll(/const [A-Z_]+ = "([a-z0-9_]+_v\d+)"/g)) ids.add(id as string);
  }
  assert.deepEqual([...ids].sort(), Object.keys(LEDGER_TREATMENTS).sort());
});

test("a blocked or unknown upgrade stops the move, and an open one does not", () => {
  const row = (migration_id: string, status: string): SourceLedgerRow =>
    ({ attempt_count: 1, changed_rows: 0, completed_at: null, migration_id, started_at: null, status, updated_at: "" });
  assert.deepEqual(ledgerRefusals([row("grant_required_fields_v1", "running"), row("renamed_connector_ids_v3", "complete")]), []);
  assert.deepEqual(ledgerRefusals([row("grant_required_fields_v1", "blocked"), row("from_a_later_version_v9", "complete")]), [
    '"grant_required_fields_v1": upgrade is blocked', '"from_a_later_version_v9": unknown upgrade',
  ]);
});

test("one row in a NOT YET table, and a blocked upgrade, each stop the command by name before the target is opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-not-yet-"));
  // Nothing listens there: reaching for the target would be a different error.
  const run = (path: string) =>
    spawnSync(process.execPath, ["--import", "tsx", CLI, "execute", "--from", path, "--to", "postgresql://postgres@127.0.0.1:1/none"], { encoding: "utf8", timeout: 60_000 });
  try {
    const first = join(dir, "first.sqlite");
    initDb(first);
    getDb().exec("INSERT INTO connector_maintenance_cursor(name, updated_at) VALUES ('run_history_backfill', '')");
    closeDb();
    const refused = run(first);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Nothing was changed.*Unmoved source tables: "connector_maintenance_cursor": 1 rows\./);

    const second = join(dir, "second.sqlite");
    initDb(second);
    getDb().exec("UPDATE storage_migration_ledger SET status = 'blocked' WHERE migration_id = 'renamed_connector_ids_v3'");
    closeDb();
    const blocked = run(second);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Nothing was changed.*"renamed_connector_ids_v3": upgrade is blocked/);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("values keep every digit and JSON keeps its form on the way", () => {
  const column = { boolean: false, bytea: false, jsonb: false, nullable: true, sqliteType: "", timestamp: false };
  const transform = buildRowTransformer({
    columns: [
      { ...column, name: "list", jsonb: true, pgType: "JSONB" },
      { ...column, name: "number", jsonb: true, pgType: "JSONB" },
      { ...column, name: "nothing", jsonb: true, pgType: "JSONB" },
      { ...column, name: "small", pgType: "INTEGER" },
      { ...column, name: "large", pgType: "BIGINT" },
      { ...column, name: "flag", boolean: true, pgType: "BOOLEAN" },
    ],
    name: "invented", primaryKey: null, skipMigration: false,
  });
  assert.deepEqual(
    transform({ flag: 1n, large: 9_007_199_254_740_993n, list: "[]", nothing: "null", number: '{"n":9007199254740993}', small: 5n }),
    ["[]", '{"n":9007199254740993}', "null", 5, 9_007_199_254_740_993n, true]
  );
  assert.throws(() => buildRowTransformer({ columns: [{ ...column, name: "t", pgType: "TEXT" }], name: "invented", primaryKey: null, skipMigration: false })({ t: Buffer.from([255]) }), /got bytes/);
});
