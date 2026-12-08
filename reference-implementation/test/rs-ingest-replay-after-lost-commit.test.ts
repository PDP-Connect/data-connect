// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Settling an unknown commit outcome: replay.
 *
 * When a write is cancelled with its COMMIT in flight, the caller cannot know whether the database kept it
 * (postgres-commit-abort-race.test.ts). The runtime path has no batch-level key. The durable identity is each
 * record's own: (connector instance, stream, record key) plus its stored JSON, which `ingestRecords` compares
 * with what is stored before it writes (`records.ts`, the unchanged-upsert check). So the runtime's
 * retry of the identical batch is itself the check "is this batch recorded?", made inside the new
 * transaction rather than before it, with no window between the check and the write.
 *
 * This proves the property that makes that sound, on the real ingest path: replaying a batch whose records were
 * already committed (the lost COMMIT had in fact landed) changes nothing, replaying one where only some
 * landed writes exactly the missing ones, and replaying one where none landed writes all of them. No record
 * is duplicated and no version is skipped or reused.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { ingestRecords } from "../server/records.ts";

const CONNECTOR = "https://probe.example/connectors/replay";

function batch(keys: readonly string[]) {
  return keys.map((key) => ({
    data: { id: key, text: `text-${key}` },
    emitted_at: "2026-08-06T00:00:00.000Z",
    key,
    stream: "messages",
  }));
}

function stored(): Array<{ record_key: string; version: number }> {
  return getDb()
    .prepare("SELECT record_key, version FROM record_changes WHERE connector_id = ? AND stream = 'messages' ORDER BY version")
    .all(CONNECTOR) as Array<{ record_key: string; version: number }>;
}

test("replaying a batch whose commit had landed changes nothing", async () => {
  initDb();
  try {
    const first = await ingestRecords(CONNECTOR, batch(["a", "b", "c"]));
    assert.deepEqual(first.map((o) => o.changed), [true, true, true]);
    const before = stored();

    const replay = await ingestRecords(CONNECTOR, batch(["a", "b", "c"]));
    assert.deepEqual(replay.map((o) => ({ accepted: o.accepted, changed: o.changed })), [
      { accepted: true, changed: false },
      { accepted: true, changed: false },
      { accepted: true, changed: false },
    ]);
    assert.deepEqual(stored(), before, "no record duplicated, no version skipped or reused");
  } finally {
    closeDb();
  }
});

test("replaying a batch where only some records had landed writes exactly the missing ones", async () => {
  initDb();
  try {
    await ingestRecords(CONNECTOR, batch(["a"])); // "b" and "c" were lost with their commit
    const replay = await ingestRecords(CONNECTOR, batch(["a", "b", "c"]));
    assert.deepEqual(replay.map((o) => o.changed), [false, true, true]);
    const rows = stored();
    assert.deepEqual(rows.map((r) => r.record_key), ["a", "b", "c"]);
    assert.deepEqual(rows.map((r) => r.version), [1, 2, 3], "versions are consecutive: nothing skipped or reused");
  } finally {
    closeDb();
  }
});

test("replaying a batch where nothing had landed writes everything once", async () => {
  initDb();
  try {
    const replay = await ingestRecords(CONNECTOR, batch(["a", "b"]));
    assert.deepEqual(replay.map((o) => o.changed), [true, true]);
    assert.deepEqual(stored().map((r) => r.record_key), ["a", "b"]);
  } finally {
    closeDb();
  }
});
