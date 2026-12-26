// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { createPreparingRecordsMarker, PREPARING_RECORDS_MESSAGE } from "../server/preparing-records-marker.ts";

type SqliteHandle = ReturnType<typeof initDb>;
const names = [
  "idx_records_lookup",
  "idx_records_version",
  "idx_record_changes_record",
  "idx_blob_bindings_record",
] as const;
const GUARDED_DROP = /\bDROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(?:idx_records_lookup|idx_records_version|idx_record_changes_record|idx_blob_bindings_record)\b/iu;
const EXPECTED_LOOKUP = "CREATE INDEX idx_records_lookup ON records(connector_instance_id, stream, record_key)";

function indexSql(db: SqliteHandle, name: string): string | undefined {
  return db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get<{ sql: string }>(name)?.sql;
}

test("a migrated SQLite file does not drop the four record indexes on reopen", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-steady-boot-indexes-"));
  t.after(() => {
    closeDb();
    rmSync(directory, { recursive: true, force: true });
  });
  const path = join(directory, "records.sqlite");
  const first = initDb(path, { onSchemaMigration: () => {} });
  assert.equal(indexSql(first, "idx_records_lookup"), EXPECTED_LOOKUP);
  const prototype = Object.getPrototypeOf(first) as Pick<SqliteHandle, "exec">;
  const original = prototype.exec;
  const statements: string[] = [];
  t.mock.method(prototype, "exec", function capture(this: SqliteHandle, sql: string) {
    statements.push(sql);
    return original.call(this, sql);
  });
  closeDb();
  statements.length = 0;

  const reopened = initDb(path, { onSchemaMigration: () => {} });
  assert.ok(statements.length > 0, "the spy must observe actual schema-building SQL");
  assert.ok(!statements.some((sql) => GUARDED_DROP.test(sql)), "no guarded index should be dropped");
  for (const name of names) {
    assert.ok(indexSql(reopened, name), name);
  }
});

test("the old records lookup definition is replaced on SQLite reopen", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-old-boot-index-"));
  t.after(() => {
    closeDb();
    rmSync(directory, { recursive: true, force: true });
  });
  const path = join(directory, "records.sqlite");
  const first = initDb(path, { onSchemaMigration: () => {} });
  first.exec("DROP INDEX idx_records_lookup; CREATE INDEX idx_records_lookup ON records(stream, record_key)");
  assert.notEqual(indexSql(first, "idx_records_lookup"), EXPECTED_LOOKUP);
  closeDb();

  const reopened = initDb(path, { onSchemaMigration: () => {} });
  assert.equal(indexSql(reopened, "idx_records_lookup"), EXPECTED_LOOKUP);
});

test("a missing word lookup index on a used file explains startup and clears on success or failure", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-preparing-boot-"));
  t.after(() => { closeDb(); rmSync(directory, {recursive:true, force:true}); });
  const path=join(directory, "records.sqlite"), note=path+".preparing-records";
  const first=initDb(path);
  first.exec("INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, text) VALUES ('old','cin_old','items','r','subject','word'); DROP INDEX idx_lexical_search_rows");
  const prototype=Object.getPrototypeOf(first) as Pick<SqliteHandle, "exec">;
  const original=prototype.exec;
  let builds=0, fail=false;
  t.mock.method(prototype,"exec",function capture(this:SqliteHandle, sql:string) {
    if (sql.startsWith("CREATE INDEX IF NOT EXISTS idx_lexical_search_rows") && !indexSql(this as SqliteHandle,"idx_lexical_search_rows")) {
      builds++;
      assert.equal(readFileSync(note,"utf8").trim(), PREPARING_RECORDS_MESSAGE);
      if(fail) throw new Error("injected unsupported word lookup index");
    }
    return original.call(this,sql);
  });
  closeDb();
  const actualMarker=createPreparingRecordsMarker(note);
  let starts=0;
  const marker={...actualMarker,start(){starts++;actualMarker.start();}};
  const opened=initDb(path, {preparing:marker});
  assert.equal(builds,1);
  assert.ok(indexSql(opened,"idx_lexical_search_rows"));
  assert.equal(existsSync(note),false);
  closeDb();
  const steady=initDb(path,{preparing:marker});
  assert.equal(builds,1);
  assert.equal(starts,1,"steady start never writes the marker");
  assert.equal(existsSync(note),false);
  steady.exec("DROP INDEX idx_lexical_search_rows");
  closeDb();
  fail=true;
  initDb(path,{preparing:marker});
  assert.equal(builds,2);
  assert.equal(existsSync(note),false);
});
