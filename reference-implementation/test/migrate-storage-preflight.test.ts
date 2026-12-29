// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { closeDb, getDb, initDb } from "../server/db.ts";

const CLI = join(import.meta.dirname, "../scripts/migrate-storage/cli.ts");
const target = new URL("../scripts/migrate-storage/postgres-target.ts", import.meta.url).href;
// Replace every target export with an observable trap. No real Postgres module
// opens a connection even when the source preflight is absent (red tests).
const exports = ["bootstrapTargetSchema", "closeTargetSchema", "currentTargetPool", "describeTargetTables", "insertBatch",
  "isTargetEmpty", "letRowsArriveAsTheyAre", "sampleRowFingerprint", "tableRowCount", "withTx"];
const guard = `data:text/javascript,${encodeURIComponent(`import { mock } from 'node:test';
const trap = () => { console.error('TARGET_TOUCHED'); throw new Error('TARGET_TOUCHED'); };
mock.module(${JSON.stringify(target)}, {namedExports:{${exports.map(name => `${name}:trap`).join(",")}}});`)}`;

function fixture(fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-preflight-"));
  const path = join(dir, "source.sqlite");
  try {
    initDb(path);
    getDb().exec(`CREATE TABLE "unmoved fixture"(value TEXT); INSERT INTO "unmoved fixture" VALUES ('invented');
      CREATE TABLE empty_fixture(value TEXT);
      CREATE TABLE semantic_search_vec_fixture(value TEXT); INSERT INTO semantic_search_vec_fixture VALUES ('invented');
      CREATE VIRTUAL TABLE unreadable_fixture USING fts5(value, content='missing_fixture');`);
    closeDb();
    fn(path);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [command, flags] of [["plan", []], ["diff", []], ["verify", []], ["execute", []], ["execute", ["--dry-run"]], ["execute", ["--allow-non-empty", "--json"]], ["execute", ["--jsonb-nul-policy", "migrate-to-blobs"]]] as const) {
  test(`${command} ${flags.join(" ")} refuses populated and unreadable unmoved tables before target access`, () => {
    fixture(path => {
      const before = readFileSync(path);
      const ledger = `${path}.jsonl`;
      const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--import", guard,
        CLI, command, "--from", path, "--to", "unused", "--quiet", "--ledger", ledger, ...flags], { encoding: "utf8", timeout: 30_000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 1, output);
      assert.doesNotMatch(output, /TARGET_TOUCHED/);
      assert.match(output, /this version cannot move a server in use/i);
      assert.match(output, /nothing was changed/i);
      assert.match(output, /unmoved fixture[^\n]*1/);
      assert.match(output, /unreadable_fixture[^\n]*unknown/i);
      assert.match(output, /semantic_search_vec_fixture[^\n]*1/);
      assert.doesNotMatch(output, /unreadable_fixture_(?:config|data|docsize|idx|content)/);
      // The upgrade ledger has a rule of its own (`ledger-rule.ts`) and no longer stops the move by having rows.
      assert.doesNotMatch(output, /storage_migration_ledger/);
      assert.doesNotMatch(output, /empty_fixture|invented|missing_fixture/);
      assert.deepEqual(readFileSync(path), before);
      assert.equal(existsSync(ledger), false, "no extraction output before preflight");
    });
  });
}


test("an empty ordinary table and a genuine derived FTS table with rows do not block plan", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-preflight-empty-"));
  const path = join(dir, "source.sqlite");
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE empty_fixture(value TEXT); CREATE VIRTUAL TABLE ref_record_search USING fts5(value); INSERT INTO ref_record_search VALUES ('invented');");
    } finally {
      db.close();
    }
    const before = readFileSync(path);
    const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--import", guard,
      CLI, "plan", "--from", path, "--to", "unused", "--quiet"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /TARGET_TOUCHED/);
    assert.deepEqual(readFileSync(path), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [sql, reason] of [
  ["CREATE VIEW records AS SELECT 'example' AS record_key", /records.*view/i],
  ["CREATE TABLE connectors(connector_id TEXT, manifest TEXT); INSERT INTO connectors VALUES ('example', '')", /invalid JSON/],
] as const) {
  test(`execute refuses ${reason} before it creates any target table`, () => {
    const dir = mkdtempSync(join(tmpdir(), "pdpp-move-refused-"));
    const path = join(dir, "source.sqlite");
    try {
      const db = new DatabaseSync(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--import", guard,
        CLI, "execute", "--from", path, "--to", "unused", "--quiet"], { encoding: "utf8", timeout: 30_000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 1, output);
      assert.doesNotMatch(output, /TARGET_TOUCHED/);
      assert.match(output, reason);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
