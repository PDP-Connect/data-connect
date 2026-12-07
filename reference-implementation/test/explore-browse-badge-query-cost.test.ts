// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { buildSqliteExploreTimelineDeps } from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import Database from "./helpers/sqlite-driver.ts";

test("browse badge batches declarations and counts once across many partitions", async () => {
  initDb(":memory:");
  const person = personScopeFromOwnerToken({});
  const stamp = "2026-12-07T10:00:00.000Z";
  const prepare = Database.prototype.prepare;
  try {
    const makeManifest = (streams: unknown[]) => JSON.stringify({ streams });
    const amount = { schema: { properties: { total: { x_pdpp_role: "amount" } } } };
    const streams = [
      ...Array.from({ length: 96 }, (_, i) => ({ name: `bucket_${i}`, ...amount })),
      { name: "part", display: { feed_role: "part" }, ...amount },
      { name: "undeclared" },
    ];
    const db = getDb();
    db.prepare("INSERT INTO connectors(connector_id,manifest) VALUES(?,?)").run("source", makeManifest(streams));
    db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,
      source_kind,source_binding_key,created_at,updated_at) VALUES(?,?,'source','Source','account',?,?,?)`)
      .run("owner-connection", person.personId, "owner", stamp, stamp);
    db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,
      source_kind,source_binding_key,created_at,updated_at) VALUES(?,?,'source','Source','account',?,?,?)`)
      .run("other-connection", "unrelated-person", "other", stamp, stamp);
    const insert = db.prepare(`INSERT INTO records(connector_id,connector_instance_id,stream,record_key,record_json,emitted_at)
      VALUES('source',?,?,?,?,?)`);
    for (const stream of streams) {
      insert.run("owner-connection", stream.name, "valid", '{"total":0}', stamp);
      insert.run("owner-connection", stream.name, "blank", '{"total":null}', stamp);
    }
    insert.run("other-connection", "bucket_0", "other-person", '{"total":7}', stamp);
    const deps = buildSqliteExploreTimelineDeps(person, true);
    const sql: string[] = [];
    Database.prototype.prepare = function observed(
      this: InstanceType<typeof Database>,
      ...args: Parameters<typeof prepare>
    ): ReturnType<typeof prepare> {
      if (typeof args[0] === "string") sql.push(args[0]);
      return prepare.apply(this, args);
    } as typeof prepare;
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0 }), 98,
      "96 amounts, 2 undeclared rows, no structural parts or unrelated person");
    assert.equal(sql.filter((query) => /SELECT COUNT\(\*\) AS cnt/.test(query)).length, 1, "one count, not one per partition");
    assert.equal(sql.filter((query) => /WITH recent AS/.test(query)).length, 1, "one declaration batch");
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0, streams: ["part"] }), 1,
      "selecting the part stream explicitly keeps its nonblank record");
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 9999 }), 0);
  } finally {
    Database.prototype.prepare = prepare;
    closeDb();
  }
});
