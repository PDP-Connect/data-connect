// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parentFactsJson, parentFactsQuery, projectParentFacts } from "../server/explore-parent-facts.ts";

test("one batch projects only manifest-declared relations and title roles", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE connectors (connector_id TEXT, manifest TEXT); CREATE TABLE records (id INTEGER, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json TEXT, deleted INTEGER)");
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
    const rows = db.prepare(parentFactsQuery("sqlite","1=1")).all(parentFactsJson(entries),3);
    assert.deepEqual(projectParentFacts(entries, rows), [
      {...entries[0],parent_facts:{record_key:"t",stream:"topics",title:"Trip itinerary",child_count:1}},
      entries[1],
    ]);
  } finally { db.close(); }
});
