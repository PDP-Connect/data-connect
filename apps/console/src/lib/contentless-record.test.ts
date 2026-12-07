// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { declaredRecordContentFields, isContentlessRecord, ownRecordContentFields, readableChildRelationships } from "@pdpp/display";
import { fingerprintIndexedSearchFields, fingerprintSearchFields } from "../../../../reference-implementation/server/search-field-fingerprint.ts";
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
  assert.deepEqual(records.map((data) => isContentlessRecord(messages, manifest.streams, data)), [true, false, false, false]);
  assert.equal(isContentlessRecord({ schema: { properties: { content: { type: "string" } } } }, [], {}), false);
});

test("a declared amount or money type is content even at zero", () => {
  for (const declaration of [{ x_pdpp_role: "amount" }, { x_pdpp_type: "currency" }]) {
    const stream = { schema: { properties: { total: declaration } } };
    assert.equal(isContentlessRecord(stream, [], { total: 0 }), false);
    assert.equal(isContentlessRecord(stream, [], { total: null }), true);
    assert.equal(isContentlessRecord(stream, [], { other: 0 }), true);

    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE records (record_json TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO records (record_json) VALUES (?)");
    insert.run('{"total":0}');
    insert.run('{"total":null}');
    insert.run('{"other":0}');
    const where: string[] = [];
    const binds: string[] = [];
    appendSqliteBrowsePredicate(where, binds, stream, []);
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
  appendSqliteBrowsePredicate(where, binds, messages, manifest.streams);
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
  appendSqliteBrowsePredicate(where, binds, messages, manifest.streams);
  const candidate = db.prepare(`SELECT json_extract(record_json, '$.id') AS id FROM records
    JOIN lexical ON lexical.rowid = records.seq WHERE ${where.join(" AND ")} ORDER BY records.seq LIMIT 2`).all(...binds);
  assert.deepEqual(candidate.map((row) => row.id), ["visible", "long"]);
  db.close();
});

test("Postgres predicate binds declaration keys and preserves prior query positions", () => {
  const where = ["stream = $1"];
  const binds: unknown[] = ["messages"];
  appendPostgresBrowsePredicate(where, binds, messages, manifest.streams);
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
    appendSqliteBrowsePredicate(where, binds, declaration, []);
    const shown = db.prepare(`SELECT seq FROM records WHERE ${where.join(" AND ")} ORDER BY seq LIMIT 2`).all(...binds);
    assert.deepEqual(shown.map(({ seq }) => seq), [6, 7]);
    const tail = db.prepare(`SELECT seq FROM records WHERE ${where.join(" AND ")} AND seq > ? ORDER BY seq LIMIT 2`).all(...binds, 7);
    assert.deepEqual(tail.map(({ seq }) => seq), [8, 9]);
    assert.deepEqual(raw.map((data) => isContentlessRecord(declaration, [], data)),
      [true, true, true, true, true, true, false, false, false, false]);
  } finally {
    db.close();
  }
});

const shipped = (name: string) => JSON.parse(readFileSync(new URL(
  `../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${name}/manifest.json`,
  import.meta.url,
), "utf8")) as { streams: { name: string }[] };
const streamOf = (m: { streams: { name: string }[] }, name: string) => m.streams.find((stream) => stream.name === name);
function browsed(m: { streams: { name: string }[] }, name: string, rows: Record<string, unknown>[]) {
  const stream = streamOf(m, name);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE records (seq INTEGER PRIMARY KEY, record_json TEXT NOT NULL)");
    rows.forEach((row, seq) => db.prepare("INSERT INTO records VALUES (?, ?)").run(seq, JSON.stringify(row)));
    const where = ["1 = 1"];
    const binds: string[] = [];
    appendSqliteBrowsePredicate(where, binds, stream, m.streams);
    return db.prepare(`SELECT seq FROM records WHERE ${where.join(" AND ")} ORDER BY seq`).all(...binds).map((row) => Number(row.seq));
  } finally {
    db.close();
  }
}

test("ChatGPT as shipped: the conversation link is not a child, so an empty system message is still hidden", () => {
  assert.deepEqual(readableChildRelationships(messages, manifest.streams), []);
  assert.deepEqual(declaredRecordContentFields(messages, manifest.streams), ["content", "blob_ref"]);
  const rows = [{ id: "m0", conversation_id: "c1", role: "system", content: "" }, { id: "m1", conversation_id: "c1", role: "user", content: "hi" }];
  assert.deepEqual(browsed(manifest, "messages", rows), [1]);
  assert.equal(isContentlessRecord(messages, manifest.streams, rows[0]!), true);
});

test("Slack as shipped: messages declare readable children, get no content filter, and a bot message with empty text is shown", () => {
  const slack = shipped("slack");
  assert.deepEqual(readableChildRelationships(streamOf(slack, "messages"), slack.streams).map((child) => [child.stream, child.foreignKey]),
    [["message_attachments", "message_id"], ["reactions", "message_id"]]);
  assert.deepEqual(declaredRecordContentFields(streamOf(slack, "messages"), slack.streams), []);
  const rows = [{ id: "b1", subtype: "bot_message", text: "", attachment_count: 1 }, { id: "h1", text: "hello" }];
  assert.deepEqual(browsed(slack, "messages", rows), [0, 1]);
  assert.equal(isContentlessRecord(streamOf(slack, "messages"), slack.streams, rows[0]!), false);
  // Its channel link up (channel_id is a field of messages) never counts; an attachment with no text still can be hidden.
  assert.deepEqual(readableChildRelationships(streamOf(slack, "message_attachments"), slack.streams), []);
  assert.deepEqual(declaredRecordContentFields(streamOf(slack, "message_attachments"), slack.streams), ["fallback", "title", "text"]);
});

test("Gmail messages get no content filter: their bodies and attachments are children", () => {
  const gmail = shipped("gmail");
  assert.deepEqual(declaredRecordContentFields(streamOf(gmail, "messages"), gmail.streams), []);
  assert.deepEqual(readableChildRelationships(streamOf(gmail, "messages"), gmail.streams).map((child) => child.stream), ["message_bodies", "attachments"]);
  assert.deepEqual(browsed(gmail, "messages", [{ id: "g1", subject: null }]), [0]);
});

test("the search index fingerprint changes for Slack messages and stays put for ChatGPT messages", () => {
  const slack = shipped("slack");
  const slackMessages = streamOf(slack, "messages");
  const before = fingerprintIndexedSearchFields(["text"], ownRecordContentFields(slackMessages));
  const after = fingerprintIndexedSearchFields(["text"], declaredRecordContentFields(slackMessages, slack.streams));
  assert.notEqual(before, after, "existing indexes of Slack messages are repaired");
  assert.equal(after, fingerprintSearchFields(["text"]));
  assert.equal(
    fingerprintIndexedSearchFields(["content"], declaredRecordContentFields(messages, manifest.streams)),
    fingerprintIndexedSearchFields(["content"], ownRecordContentFields(messages)),
  );
});

test("Codex as shipped: sessions and messages link up to sessions, so an empty session or message is still hidden", () => {
  const codex = shipped("codex");
  assert.deepEqual(readableChildRelationships(streamOf(codex, "sessions"), codex.streams), []);
  assert.deepEqual(browsed(codex, "sessions", [{ id: "s0", title: "" }, { id: "s1", title: "Fix the build" }]), [1]);
  assert.deepEqual(browsed(codex, "messages", [{ id: "c0", session_id: "s1", role: "user", content: "" }, { id: "c1", session_id: "s1", role: "user", content: "hi" }]), [1]);
});
