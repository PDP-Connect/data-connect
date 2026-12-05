// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseFieldRole } from "@pdpp/display";
import {
  type ReadingQuery,
  decodeDeclaredText,
  loadReadingWindow,
  readingEntries,
  readingParentOf,
  readingViewEdge,
} from "./reading-view.ts";

// The shipped ChatGPT manifest, pinned by the reference tests. Nothing below names ChatGPT in the
// code under test; the manifest is only the real-shaped input.
const manifest = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "../../reference-implementation/test/fixtures/shipped-manifests/connectors/chatgpt/manifest.json"), "utf8"),
) as { streams: { name: string; schema?: { properties: Record<string, Record<string, unknown>> } }[] };
// The same manifest with the one declaration the connector repo still has to add: the boolean that is
// true on the path a person reads. The shipped manifest does not declare it yet.
const declared = structuredClone(manifest);
const declaredMessages = declared.streams.find((stream) => stream.name === "messages");
assert.ok(declaredMessages?.schema);
declaredMessages.schema.properties.on_current_branch = { ...declaredMessages.schema.properties.on_current_branch, x_pdpp_role: "reading-path" };

test("a stream whose children declare an author and a body is read as a conversation", () => {
  assert.deepEqual(readingViewEdge(manifest.streams as never, "conversations"), {
    actorField: "role",
    bodyEncoding: "pdpp-safe-escape-v1",
    bodyField: "content",
    childStream: "messages",
    foreignKey: "conversation_id",
    orderField: "create_time",
  });
});

test("the shipped manifest does not yet say which messages are on the path read, and the view says so by having no path field", () => {
  assert.equal(readingViewEdge(manifest.streams as never, "conversations")?.pathField, undefined);
  assert.equal(readingViewEdge(declared.streams as never, "conversations")?.pathField, "on_current_branch");
});

test("a child whose order field the manifest does not declare as boundable is not read in order", () => {
  const unbounded = structuredClone(manifest);
  const messages = unbounded.streams.find((stream) => stream.name === "messages") as unknown as { query: { range_filters: Record<string, string[]> } };
  messages.query.range_filters = {};
  assert.equal(readingViewEdge(unbounded.streams as never, "conversations"), null);
});

test("children without an author and a body, or a stream with no children, are not a reading view", () => {
  assert.equal(readingViewEdge(manifest.streams as never, "memories"), null);
  // shared_conversations belongs to a conversation too, but declares no author and no body.
  assert.equal(readingViewEdge(manifest.streams as never, "shared_conversations"), null);
  const ledger = [
    { name: "accounts" },
    {
      name: "transactions",
      cursor_field: "date",
      query: { range_filters: { date: ["gte", "lt"] } },
      relationships: [{ name: "account", stream: "accounts", foreign_key: "account_id", cardinality: "has_one" }],
      schema: { properties: { payee: { x_pdpp_role: "primary-title" }, date: { x_pdpp_role: "event-time" } } },
    },
  ];
  assert.equal(readingViewEdge(ledger as never, "accounts"), null);
});

test("a child with no declared order is not read in order", () => {
  const streams = [
    { name: "threads" },
    {
      name: "notes",
      query: { range_filters: { created: ["gte", "lt"] } },
      relationships: [{ name: "thread", stream: "threads", foreign_key: "thread_id", cardinality: "has_one" }],
      schema: { properties: { who: { x_pdpp_role: "actor" }, text: { x_pdpp_role: "primary-title" } } },
    },
  ];
  assert.equal(readingViewEdge(streams as never, "threads"), null);
});

test("a message finds the conversation it belongs to from the declared foreign key", () => {
  assert.deepEqual(readingParentOf(manifest.streams as never, "messages", { conversation_id: "c-1", role: "user" }), {
    parentKey: "c-1",
    parentStream: "conversations",
  });
  assert.equal(readingParentOf(manifest.streams as never, "messages", { role: "user" }), null);
  assert.equal(readingParentOf(manifest.streams as never, "memories", { conversation_id: "c-1" }), null);
});

const edge = readingViewEdge(manifest.streams as never, "conversations");
const pathEdge = readingViewEdge(declared.streams as never, "conversations");
assert.ok(edge && pathEdge);

const record = (id: string, data: Record<string, unknown>) => ({ data, id });

test("empty and unauthored-empty messages are not shown; the rest keep who wrote them and their text", () => {
  const entries = readingEntries(
    [
      record("c:1", { content: "", create_time: null, role: "system" }),
      record("c:2", { content: "Which whey isolate is cheapest per gram?", create_time: "2026-12-04T10:00:00Z", role: "user" }),
      record("c:3", { content: null, create_time: "2026-12-04T10:00:01Z", role: "system" }),
      record("c:4", { content: "  \n ", create_time: "2026-12-04T10:00:02Z", role: "tool" }),
      record("c:5", { content: "Bulk powders are usually cheapest.", create_time: "2026-12-04T10:00:03Z", role: "assistant" }),
      record("c:6", { content: "No author declared on this one", create_time: "2026-12-04T10:00:04Z", role: null }),
    ],
    edge,
  );
  assert.deepEqual(
    entries.map(({ actor, id, text }) => ({ actor, id, text })),
    [
      { actor: "User", id: "c:2", text: "Which whey isolate is cheapest per gram?" },
      { actor: "Assistant", id: "c:5", text: "Bulk powders are usually cheapest." },
      { actor: null, id: "c:6", text: "No author declared on this one" },
    ],
  );
});

test("text in the declared safe-escape encoding is decoded; other text is left alone", () => {
  assert.equal(decodeDeclaredText("a\\u0000b \\u005Cu0041 c\\u000B", "pdpp-safe-escape-v1"), "a\u0000b \\u0041 c\u000B");
  assert.equal(decodeDeclaredText("a\\u0000b", undefined), "a\\u0000b");
  // A \uXXXX the encoding never writes (a printable letter) is source text, not an escape.
  assert.equal(decodeDeclaredText("\\u0041", "pdpp-safe-escape-v1"), "\\u0041");
});

// An in-memory resource server: one conversation of 5,000 messages and some from other conversations.
// It implements the same filter / range / order / limit / cursor contract the records API documents.
function store(total: number) {
  const rows = [
    ...Array.from({ length: total }, (_, n) =>
      record(`conv-big:node-${String(n).padStart(5, "0")}`, {
        content: `message ${n}`,
        conversation_id: "conv-big",
        create_time: new Date(Date.UTC(2026, 11, 4, 0, 0, n)).toISOString(),
        on_current_branch: true,
        role: n % 2 ? "assistant" : "user",
      }),
    ),
    // Regenerated replies the source emitted beside the ones kept: same conversation, off the path.
    ...Array.from({ length: Math.min(total, 20) }, (_, n) =>
      record(`conv-big:alt-${String(n).padStart(5, "0")}`, {
        content: `regenerated ${n}`,
        conversation_id: "conv-big",
        create_time: new Date(Date.UTC(2026, 11, 4, 0, 0, n, 500)).toISOString(),
        on_current_branch: false,
        role: "assistant",
      }),
    ),
    record("conv-other:node-1", { content: "elsewhere", conversation_id: "conv-other", create_time: "2026-12-04T00:00:00.000Z", role: "user" }),
  ];
  const calls: Parameters<ReadingQuery>[0][] = [];
  const query: ReadingQuery = async (opts) => {
    calls.push(opts);
    let matching = rows.filter((row) => Object.entries(opts.filter).every(([field, value]) => String(row.data[field]) === value));
    for (const [field, ops] of Object.entries(opts.range ?? {})) {
      matching = matching.filter((row) => {
        const value = row.data[field];
        if (typeof value !== "string") return false;
        return (
          (ops.gte === undefined || value >= ops.gte) &&
          (ops.gt === undefined || value > ops.gt) &&
          (ops.lt === undefined || value < ops.lt) &&
          (ops.lte === undefined || value <= ops.lte)
        );
      });
    }
    matching = [...matching].sort((a, b) => String(a.data.create_time).localeCompare(String(b.data.create_time)) || a.id.localeCompare(b.id));
    if (opts.order === "desc") matching.reverse();
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const data = matching.slice(start, start + opts.limit);
    const more = start + opts.limit < matching.length;
    return { data, has_more: more, next_cursor: more ? String(start + opts.limit) : undefined };
  };
  return { calls, query, rows };
}

test("the first page is the start of the conversation, in order, and never more than a page", async () => {
  const { calls, query } = store(5000);
  const window = await loadReadingWindow({ edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(window.records.length, 40);
  assert.equal(window.records[0]?.id, "conv-big:node-00000");
  assert.equal(window.records[39]?.id, "conv-big:node-00039");
  assert.equal(window.earlierId, null);
  assert.equal(window.nextCursor, "40");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.filter, { conversation_id: "conv-big", on_current_branch: "true" });
  assert.equal(calls[0]?.order, "asc");
});

test("a message deep in a long conversation loads a window around it, not the conversation", async () => {
  const { calls, query } = store(5000);
  const focus = "conv-big:node-04321";
  const window = await loadReadingWindow({
    around: { id: focus, orderValue: new Date(Date.UTC(2026, 11, 4, 0, 0, 4321)).toISOString() },
    edge: pathEdge,
    parentKey: "conv-big",
    query,
    size: 40,
  });
  const ids = window.records.map((r) => r.id);
  assert.ok(ids.includes(focus));
  assert.ok(window.records.length <= 40, `${window.records.length} records loaded`);
  assert.ok(calls.length <= 2);
  assert.ok(calls.every((call) => call.limit <= 40));
  // Oldest first, with some messages before the focus and the rest after it.
  assert.deepEqual(ids, [...ids].sort());
  assert.ok(ids.indexOf(focus) > 0 && ids.indexOf(focus) < ids.length - 1);
  assert.equal(window.earlierId, ids[0]);
  assert.ok(window.nextCursor);
  // Only this conversation's messages.
  assert.ok(ids.every((id) => id.startsWith("conv-big:")));
});

test("asking to read around the very first message shows no earlier link", async () => {
  const { query } = store(300);
  const window = await loadReadingWindow({
    around: { id: "conv-big:node-00002", orderValue: new Date(Date.UTC(2026, 11, 4, 0, 0, 2)).toISOString() },
    edge: pathEdge,
    parentKey: "conv-big",
    query,
    size: 40,
  });
  assert.equal(window.records[0]?.id, "conv-big:node-00000");
  assert.equal(window.earlierId, null);
});

test("a message with no order value opens at the start of its conversation", async () => {
  const { query } = store(100);
  const window = await loadReadingWindow({ around: { id: "conv-big:x", orderValue: null }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(window.records[0]?.id, "conv-big:node-00000");
  assert.equal(window.earlierId, null);
});

test("a later page continues from the server's cursor and offers the earlier page", async () => {
  const { query } = store(300);
  const window = await loadReadingWindow({ cursor: "40", edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(window.records[0]?.id, "conv-big:node-00040");
  assert.equal(window.earlierId, "conv-big:node-00040");
  assert.equal(window.nextCursor, "80");
});

test("messages off the path read are never loaded when the manifest declares the path", async () => {
  const { calls, query } = store(300);
  const first = await loadReadingWindow({ edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  const around = await loadReadingWindow({
    around: { id: "conv-big:node-00010", orderValue: new Date(Date.UTC(2026, 11, 4, 0, 0, 10)).toISOString() },
    edge: pathEdge,
    parentKey: "conv-big",
    query,
    size: 40,
  });
  for (const window of [first, around]) {
    assert.ok(window.records.every((r) => !r.id.includes("alt-")), "no regenerated reply is read as part of the conversation");
  }
  assert.ok(calls.every((call) => call.filter.on_current_branch === "true"));
  // Without the declaration the same rows interleave: this is what the manifest line prevents.
  const undeclared = await loadReadingWindow({ edge, parentKey: "conv-big", query, size: 40 });
  assert.ok(undeclared.records.some((r) => r.id.includes("alt-")));
});

test("a page after a window around a message keeps that window's bound, so the server's cursor still fits the query", async () => {
  const { calls, query } = store(300);
  const orderValue = new Date(Date.UTC(2026, 11, 4, 0, 0, 100)).toISOString();
  const around = { id: "conv-big:node-00100", orderValue };
  const first = await loadReadingWindow({ around, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.ok(first.nextCursor);
  const next = await loadReadingWindow({ around, cursor: first.nextCursor, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  const last = calls.at(-1);
  assert.deepEqual(last?.range, { create_time: { gte: orderValue } });
  assert.equal(last?.cursor, first.nextCursor);
  assert.equal(next.records[0]?.id, "conv-big:node-00100".replace("00100", String(100 + (first.records.length - 12)).padStart(5, "0")));
});

test("reading-path is read from the manifest and is not a card slot, so no record card changes", () => {
  assert.equal(parseFieldRole("reading-path"), null);
});
