// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import { initDb, getDb, closeDb } from "../../reference-implementation/server/db.ts";
import { fillSqlite, parseFillArgs } from "./fill-sqlite.ts";
import { measureSqlite } from "./measure-sqlite.ts";

test("a fill cannot select an existing SQLite database", () => {
  assert.equal(parseFillArgs(["--records","3000"]),3000);
  assert.throws(()=>parseFillArgs(["--database","/tmp/never-open.sqlite"]));
  assert.throws(()=>parseFillArgs(["--records","0"]));
});

test("three thousand synthetic records use real SQLite schema, record changes, lexical index and event sequence", {timeout:60_000}, async () => {
  const fill=await fillSqlite(3000);
  try{
    assert.equal(fill.counts.records,3000);
    assert.ok(fill.counts.indexed>0);
    assert.ok(fill.counts.runs>0 && fill.counts.events>0);
    initDb(fill.path);
    const db=getDb();
    assert.equal((db.prepare("SELECT count(*) n FROM records").get() as {n:number}).n,3000);
    assert.equal((db.prepare("SELECT count(*) n FROM record_changes").get() as {n:number}).n,3000);
    assert.equal((db.prepare("SELECT sum(max_version) n FROM version_counter").get() as {n:number}).n,3000);
    assert.equal((db.prepare("SELECT count(*) n FROM spine_events WHERE event_seq IS NOT NULL").get() as {n:number}).n,fill.counts.events);
    assert.equal((db.prepare("SELECT count(*) n FROM lexical_search_index").get() as {n:number}).n,fill.counts.indexed);
    closeDb();
    const report=await measureSqlite(fill);
    assert.equal(report.reads.length,9);
    for(const row of report.reads){
      assert.ok(row.firstMs!>=0 && row.medianMs!>=0);
      assert.ok(row.firstStatements!>0 && row.medianStatements!>0, row.name);
      assert.ok(row.slow.length>0 && row.slow.every(q=>q.sql && q.plan!==undefined));
    }
    assert.ok(report.reads.find(r=>r.name==="Explore page 2")!.firstRows!>0);
  }finally{closeDb();rmSync(fill.root,{recursive:true,force:true});}
});
