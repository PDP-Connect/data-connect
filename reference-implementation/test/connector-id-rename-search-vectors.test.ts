// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";

// The usual update: the extension loads, and an earlier version stored search entries under an old connector id.
test("a database with search entries under an old connector id opens and keeps them", () => {
  const folder = mkdtempSync(join(tmpdir(), "vec-rename-"));
  const file = join(folder, "db.sqlite");
  try {
    initDb(file);
    const db = getDb();
    assert.equal(db.vectorIndexKind, "sqlite-vec");
    db.prepare(
      "INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('claude_code', '{}', ?)",
    ).run("2026-07-16T00:00:00.000Z");
    db.exec(`CREATE VIRTUAL TABLE semantic_search_vec USING vec0(
      connector_instance_id TEXT PARTITION KEY, connector_id TEXT, scope_key TEXT,
      +record_key TEXT, embedding FLOAT[32] distance_metric=cosine)`);
    const scope = JSON.stringify(["items", "subject"]);
    const vector = Buffer.alloc(128);
    vector.writeFloatLE(1, 0);
    const insert =
      db.prepare(`INSERT INTO semantic_search_vec(rowid,connector_instance_id,connector_id,scope_key,record_key,embedding)
      VALUES (?,'cin_synthetic',?,?,?,?)`);
    insert.run(1n, "claude_code", scope, "renamed", vector);
    insert.run(2n, "other", scope, "untouched", vector);
    closeDb();
    initDb(file);
    assert.deepEqual(
      getDb()
        .prepare(
          "SELECT rowid, connector_id, record_key, hex(embedding) AS vector FROM semantic_search_vec ORDER BY rowid",
        )
        .all(),
      [
        {
          connector_id: "claude-code",
          record_key: "renamed",
          rowid: 1,
          vector: vector.toString("hex").toUpperCase(),
        },
        {
          connector_id: "other",
          record_key: "untouched",
          rowid: 2,
          vector: vector.toString("hex").toUpperCase(),
        },
      ],
    );
  } finally {
    closeDb();
    rmSync(folder, { recursive: true, force: true });
  }
});
