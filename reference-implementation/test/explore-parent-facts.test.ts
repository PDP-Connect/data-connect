// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parentFactsJson, parentFactsQuery, projectParentFacts } from "../server/explore-parent-facts.ts";
import { personScopeFromOwnerSession } from "../server/person-scope.ts";

test("one batch projects only manifest-declared relations and title roles", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE connectors (connector_id TEXT, manifest TEXT); CREATE TABLE records (id INTEGER, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json TEXT, deleted INTEGER); CREATE TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT); CREATE TABLE people (subject_id TEXT)");
    db.exec("INSERT INTO connector_instances VALUES ('a','owner-a'),('b','owner-b')");
    // Two owners are two people: the person filter reads how many people the server has had.
    db.exec("INSERT INTO people VALUES ('owner-a'),('owner-b')");
    const manifest = { streams: [
      { name: "topics", schema: { properties: { caption: { x_pdpp_role: "primary-title" }, title: {} } } },
      { name: "remarks", relationships: [{ cardinality: "has_one", stream: "topics", foreign_key: "topic_ref" }] },
      { name: "messages" },
    ] };
    db.prepare("INSERT INTO connectors VALUES (?,?)").run("fixture", JSON.stringify(manifest));
    const insert = db.prepare("INSERT INTO records VALUES (?,?,?,?,?,?)");
    insert.run(1,"a","topics","t",JSON.stringify({caption:"Trip itinerary",title:"Wrong title"}),0);
    insert.run(2,"a","remarks","r",JSON.stringify({topic_ref:"t"}),0);
    insert.run(3,"b","remarks","same-key",JSON.stringify({topic_ref:"t"}),0);
    insert.run(4,"a","remarks","later",JSON.stringify({topic_ref:"t"}),0);
    insert.run(5,"a","remarks","deleted",JSON.stringify({topic_ref:"t"}),1);
    const entries = ["remarks","messages"].map(stream => ({
      connector_id:"fixture",connector_instance_id:"a",stream,data:{topic_ref:"t"},
      object:"timeline_record" as const,record_key:"r",semantic_time:"",emitted_at:"",
    }));
    const person = personScopeFromOwnerSession({ ownerSession: { sub: "owner-a" } }, null);
    const query = parentFactsQuery("sqlite", person, parentFactsJson(entries), 3);
    const rows = db.prepare(query.sql).all(...query.params);
    assert.deepEqual(projectParentFacts(entries, rows), [
      {...entries[0],parent_facts:{record_key:"t",stream:"topics",title:"Trip itinerary"}},
      entries[1],
    ]);
  } finally { db.close(); }
});

test("the parent lookup reads parent rows by key only, never scanning child streams", () => {
  // Counting children matched a JSON field with no index and took tens of seconds on a large mailbox.
  const person = personScopeFromOwnerSession({ ownerSession: { sub: "owner-a" } }, null);
  for (const dialect of ["sqlite", "postgres"] as const) {
    const { sql } = parentFactsQuery(dialect, person, "[]", 1);
    assert.equal(sql.match(/\brecords\b/gu)?.length, 1, `${dialect}: one read of records`);
    assert.match(sql, /p\.record_key = t\.parent_key/u);
  }
});
