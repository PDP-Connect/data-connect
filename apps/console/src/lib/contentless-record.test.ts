// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isContentlessRecord } from "@pdpp/display";
import { appendPostgresBrowsePredicate, appendSqliteBrowsePredicate } from "../../../../reference-implementation/server/browse-content.ts";

import { groupDateFallbackRuns } from "../app/(console)/explore/explore-presentation.ts";

const manifest = JSON.parse(readFileSync(new URL(
  "../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/chatgpt/manifest.json",
  import.meta.url,
), "utf8"));
const messages = manifest.streams.find((stream: { name: string }) => stream.name === "messages");
const records = [
  { id: "hidden", role: "tool", content: " \t" },
  { id: "visible", role: "assistant", content: "Normal message" },
  { id: "long", role: "assistant", content: null, blob_ref: { blob_id: "stored-message" } },
  { id: "later", role: "assistant", content: "Later message" },
];

test("declarations distinguish a textless ChatGPT step from regular and projected text", () => {
  assert.deepEqual(records.map((data) => isContentlessRecord(messages, data)), [true, false, false, false]);
  assert.equal(isContentlessRecord({ schema: { properties: { content: { type: "string" } } } }, {}), false);
});

test("a declared amount or money type is content even at zero", () => {
  for (const declaration of [{ x_pdpp_role: "amount" }, { x_pdpp_type: "currency" }]) {
    const stream = { schema: { properties: { total: declaration } } };
    assert.equal(isContentlessRecord(stream, { total: 0 }), false);
    assert.equal(isContentlessRecord(stream, { total: null }), true);
    assert.equal(isContentlessRecord(stream, { other: 0 }), true);

    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE records (record_json TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO records (record_json) VALUES (?)");
    insert.run('{"total":0}');
    insert.run('{"total":null}');
    insert.run('{"other":0}');
    const where: string[] = [];
    const binds: string[] = [];
    appendSqliteBrowsePredicate(where, binds, stream);
    assert.deepEqual(db.prepare(`SELECT record_json FROM records WHERE ${where.join(" AND ")}`).all(...binds).map((row) => row.record_json), ['{"total":0}']);
    db.close();
  }
});

test("browse query filters before LIMIT but leaves the stored count alone", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records (seq INTEGER PRIMARY KEY, record_json TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO records (record_json) VALUES (?)");
  for (const data of records) {
    insert.run(JSON.stringify(data));
  }
  const where: string[] = [];
  const binds: string[] = [];
  appendSqliteBrowsePredicate(where, binds, messages);
  const visible = db.prepare(`SELECT json_extract(record_json, '$.id') AS id FROM records WHERE ${where.join(" AND ")} ORDER BY seq LIMIT 2`).all(...binds);
  assert.deepEqual(visible.map((row) => row.id), ["visible", "long"]);
  assert.equal(db.prepare("SELECT count(*) AS stored FROM records").get()?.stored, 4);
  const groups = groupDateFallbackRuns(visible.map(() => ({
    connectionId: "chat-account",
    connectorId: "chatgpt",
    sourceName: "ChatGPT",
    stream: "messages",
  })));
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0] && "run" in groups[0] && [groups[0].label, groups[0].run.length], ["2 messages from ChatGPT", 2]);
  db.close();
});

test("lexical candidate cap sees only browsable records", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records (seq INTEGER PRIMARY KEY, record_json TEXT NOT NULL)");
  db.exec("CREATE VIRTUAL TABLE lexical USING fts5(searchable)");
  for (const data of records) {
    db.prepare("INSERT INTO records (record_json) VALUES (?)").run(JSON.stringify(data));
    db.prepare("INSERT INTO lexical (searchable) VALUES (?)").run("query match for each record");
  }
  const where = ["lexical MATCH ?"];
  const binds = ["query"];
  appendSqliteBrowsePredicate(where, binds, messages);
  const candidate = db.prepare(`SELECT json_extract(record_json, '$.id') AS id FROM records
    JOIN lexical ON lexical.rowid = records.seq WHERE ${where.join(" AND ")} ORDER BY records.seq LIMIT 2`).all(...binds);
  assert.deepEqual(candidate.map((row) => row.id), ["visible", "long"]);
  db.close();
});

test("Postgres predicate binds declaration keys and preserves prior query positions", () => {
  const where = ["stream = $1"];
  const binds: unknown[] = ["messages"];
  appendPostgresBrowsePredicate(where, binds, messages);
  assert.deepEqual(binds.slice(0, 2), ["messages", ["content", "blob_ref"]]);
  assert.ok(where[1]?.includes("ANY($2::text[])"));
  assert.ok(where[1]?.includes("$3::text"));
});

test("undefined, empty containers and false cannot take a slot from real content", () => {
  const declaration = { schema: { properties: { content: { x_pdpp_role: "secondary" } } } };
  const raw = [{}, { content: null }, { content: " \t" }, { content: {} },
    { content: [] }, { content: false }, { content: 0 }, { content: true },
    { content: ["item"] }, { content: { name: "item" } }];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE records (seq INTEGER PRIMARY KEY, record_json TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO records VALUES (?, ?)");
    for (const [seq, data] of raw.entries()) insert.run(seq, JSON.stringify(data));
    const where: string[] = [];
    const binds: string[] = [];
    appendSqliteBrowsePredicate(where, binds, declaration);
    const shown = db.prepare(`SELECT seq FROM records WHERE ${where.join(" AND ")} ORDER BY seq LIMIT 2`).all(...binds);
    assert.deepEqual(shown.map(({ seq }) => seq), [6, 7]);
    const tail = db.prepare(`SELECT seq FROM records WHERE ${where.join(" AND ")} AND seq > ? ORDER BY seq LIMIT 2`).all(...binds, 7);
    assert.deepEqual(tail.map(({ seq }) => seq), [8, 9]);
    assert.deepEqual(raw.map((data) => isContentlessRecord(declaration, data)),
      [true, true, true, true, true, true, false, false, false, false]);
  } finally {
    db.close();
  }
});
