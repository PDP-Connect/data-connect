// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { parseFieldRole } from "@pdpp/display";
import { chatgptStreams } from "./reading-view-fixture.ts";
import {
  type ReadingQuery,
  decodeDeclaredText,
  loadReadingWindow,
  readingEntries,
  readingParentOf,
  readingViewEdge,
  singularKind,
  validReadingBound,
} from "./reading-view.ts";

// The pinned ChatGPT manifest with the declarations the connector repo still has to add (see
// reading-view-fixture.ts). Nothing under test names ChatGPT; the manifest is only the real-shaped input.
const manifest = { streams: chatgptStreams() };
const today = { streams: chatgptStreams({ actorValues: false, readingPath: false }) };
const noPath = { streams: chatgptStreams({ readingPath: false }) };
const noKinds = { streams: chatgptStreams({ actorValues: false }) };

test("a stream whose children declare an author and a body is read as a conversation", () => {
  assert.deepEqual(readingViewEdge(manifest.streams as never, "conversations"), {
    actorField: "role",
    actorValues: { assistant: "service", system: "step", tool: "step", user: "self" },
    bodyEncoding: "pdpp-safe-escape-v1",
    bodyField: "content",
    childStream: "messages",
    eventTimeField: "create_time",
    foreignKey: "conversation_id",
    orderField: "create_time",
    orderFormat: "date-time",
    pathField: "on_current_branch",
  });
});

test("a manifest that declares no reading-path or actor kinds still reads, with neither", () => {
  const edgeToday = readingViewEdge(today.streams as never, "conversations");
  assert.ok(edgeToday);
  assert.equal(edgeToday.pathField, undefined);
  assert.equal(edgeToday.actorValues, undefined);
});

test("only well formed actor value lists are read; a value in two classes names nobody", () => {
  const streams = chatgptStreams();
  const role = streams.find((stream) => stream.name === "messages")?.schema?.properties.role;
  assert.ok(role);
  role.x_pdpp_actor_values = { bot: ["x"], critic: ["critic", ""], self: ["user", 7], service: "assistant", step: ["tool"] };
  assert.deepEqual(readingViewEdge(streams as never, "conversations")?.actorValues, { tool: "step", user: "self" });
  role.x_pdpp_actor_values = { other: ["critic", "user"], self: ["user"], service: ["assistant"] };
  assert.deepEqual(readingViewEdge(streams as never, "conversations")?.actorValues, { assistant: "service", critic: "other" });
  role.x_pdpp_actor_values = "self";
  assert.equal(readingViewEdge(streams as never, "conversations")?.actorValues, undefined);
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

test("a relationship from a stream to itself is not a parent to read inside", () => {
  const self = { ...manifest.streams.find((s) => s.name === "messages"), relationships: [{ cardinality: "has_one", foreign_key: "parent_id", name: "parent", stream: "messages" }] };
  const drawn = { content: "Hello", create_time: "2026-12-04T00:00:00.000Z", on_current_branch: true, parent_id: "m-0", role: "user" };
  assert.equal(readingParentOf([self] as never, "messages", drawn), null);
});

test("a message the reading view can draw finds its conversation; one it cannot says so", () => {
  const drawn = { content: "Hello", conversation_id: "c-1", create_time: "2026-12-04T00:00:00.000Z", on_current_branch: true, role: "user" };
  assert.deepEqual(readingParentOf(manifest.streams as never, "messages", drawn), { parentKey: "c-1", parentStream: "conversations", readable: true });
  const readable = (data: Record<string, unknown>, streams = manifest.streams) => readingParentOf(streams as never, "messages", data)?.readable;
  // Off the path read, or not saying: the reading query filters it out too.
  assert.equal(readable({ ...drawn, on_current_branch: false }), false);
  assert.equal(readable({ ...drawn, on_current_branch: undefined }), false);
  // Nothing to read in it (no body, or only blanks): the conversation would drop it.
  assert.equal(readable({ ...drawn, content: null }), false);
  assert.equal(readable({ ...drawn, content: " \n " }), false);
  // No time: it cannot be placed in the order.
  assert.equal(readable({ ...drawn, create_time: null }), false);
  // No declared path: every child is on it.
  assert.equal(readable({ ...drawn, on_current_branch: false }, noPath.streams), true);
  assert.equal(readingParentOf(manifest.streams as never, "messages", { role: "user" }), null);
  assert.equal(readingParentOf(manifest.streams as never, "memories", { conversation_id: "c-1" }), null);
});

const edge = readingViewEdge(noPath.streams as never, "conversations");
const pathEdge = readingViewEdge(manifest.streams as never, "conversations");
const noKindsEdge = readingViewEdge(noKinds.streams as never, "conversations");
assert.ok(edge && pathEdge && noKindsEdge);

const record = (id: string, data: Record<string, unknown>) => ({ data, id });

const mixed = [
  record("c:1", { content: "", create_time: null, role: "system" }),
  record("c:2", { content: "Which whey isolate is cheapest per gram?", create_time: "2026-12-04T10:00:00Z", role: "user" }),
  record("c:3", { content: null, create_time: "2026-12-04T10:00:01Z", role: "system" }),
  record("c:4", { content: "search(whey isolate)", create_time: "2026-12-04T10:00:02Z", role: "tool" }),
  record("c:5", { content: "results: 14 pages", create_time: "2026-12-04T10:00:03Z", role: "tool" }),
  record("c:6", { content: "Bulk powders are usually cheapest.", create_time: "2026-12-04T10:00:04Z", role: "assistant" }),
  record("c:7", { content: "  \n ", create_time: "2026-12-04T10:00:05Z", role: "tool" }),
  record("c:8", { content: "No author named on this one", create_time: "2026-12-04T10:00:06Z", role: null }),
  record("c:9", { content: "An author declared other is shown as written", create_time: "2026-12-04T10:00:07Z", role: "critic" }),
];

test("a declared owner and service are named by class; steps between messages are one group; empty rows are gone", () => {
  const withOther = { ...pathEdge, actorValues: { ...pathEdge.actorValues, critic: "other" as const } };
  assert.deepEqual(readingEntries(mixed, withOther), [
    { by: { who: "self" }, eventAt: "2026-12-04T10:00:00.000Z", id: "c:2", kind: "message", text: "Which whey isolate is cheapest per gram?" },
    { id: "c:4", kind: "steps", steps: [{ id: "c:4", text: "search(whey isolate)" }, { id: "c:5", text: "results: 14 pages" }] },
    { by: { who: "service" }, eventAt: "2026-12-04T10:00:04.000Z", id: "c:6", kind: "message", text: "Bulk powders are usually cheapest." },
    { by: null, eventAt: "2026-12-04T10:00:06.000Z", id: "c:8", kind: "message", text: "No author named on this one" },
    { by: { name: "critic", who: "other" }, eventAt: "2026-12-04T10:00:07.000Z", id: "c:9", kind: "message", text: "An author declared other is shown as written" },
  ]);
});

test("steps separated by a message are separate groups, and an empty step is not counted", () => {
  const groups = readingEntries(
    [
      record("c:1", { content: "step one", role: "tool" }),
      record("c:2", { content: "", role: "tool" }),
      record("c:3", { content: "hello", role: "user" }),
      record("c:4", { content: "step two", role: "system" }),
    ],
    pathEdge,
  ).filter((item) => item.kind === "steps");
  assert.deepEqual(groups.map((group) => group.kind === "steps" && group.steps.map((step) => step.id)), [["c:1"], ["c:4"]]);
});

test("without declared author values, safe sender words are tidied and tool and system rows stay unfolded", () => {
  const values = ["  assistant  ", "user", "system", "tool", "other Sender", "a1b2c3d4e5f6", "a1b2 c3d4 e5f6", "Actor <name@example.test>", "42", "A\u200Bctor", null];
  const names = ["Assistant", "User", "System", "Tool", "Other Sender", null, null, null, null, null, null];
  const items = readingEntries(values.map((role, index) => record(String(index), { content: "Sample message", role })), noKindsEdge);
  assert.deepEqual(items.map((item) => item.kind), values.map(() => "message"));
  assert.deepEqual(items.map((item) => item.kind === "message" ? item.by : null),
    names.map((name) => name === null ? null : { name, who: "other" }));
});

test("an ineffective author declaration does not expose an unclassified value", () => {
  const streams = chatgptStreams();
  const role = streams.find((stream) => stream.name === "messages")?.schema?.properties.role;
  assert.ok(role);
  role.x_pdpp_actor_values = { self: ["example"], other: ["example"] };
  const edge = readingViewEdge(streams as never, "conversations");
  assert.ok(edge);
  assert.deepEqual(readingEntries([record("r1", { content: "Sample message", role: "example" })], edge), [
    { by: null, id: "r1", kind: "message", text: "Sample message" },
  ]);
});

test("text in the declared safe-escape encoding is decoded; other text is left alone", () => {
  assert.equal(decodeDeclaredText("a\\u0000b \\u005Cu0041 c\\u000B", "pdpp-safe-escape-v1"), "a\u0000b \\u0041 c\u000B");
  assert.equal(decodeDeclaredText("a\\u0000b", undefined), "a\\u0000b");
  // A \uXXXX the encoding never writes (a printable letter) is source text, not an escape.
  assert.equal(decodeDeclaredText("\\u0041", "pdpp-safe-escape-v1"), "\\u0041");
});

// An in-memory resource server: one conversation of 5,000 messages and some from other conversations.
// It implements the same filter / range / order / limit / cursor contract the records API documents.
function store(total: number, extra: { id: string; data: Record<string, unknown> }[] = [], hooks: { afterRead?: (reads: number, rows: { id: string; data: Record<string, unknown> }[]) => void } = {}) {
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
    ...extra,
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
    const order = (a: { id: string; data: Record<string, unknown> }, b: { id: string; data: Record<string, unknown> }) => String(a.data.create_time).localeCompare(String(b.data.create_time)) || a.id.localeCompare(b.id);
    matching = [...matching].sort(order);
    if (opts.order === "desc") matching.reverse();
    // A keyset cursor, as the server issues: the last record's order value and id; the next page is what follows it.
    let start = 0;
    if (opts.cursor) {
      const [time, id] = JSON.parse(Buffer.from(opts.cursor, "base64url").toString()) as [string, string];
      const after = matching.findIndex((row) => order(row, { data: { create_time: time }, id }) > 0);
      start = after < 0 ? matching.length : after;
    }
    const data = matching.slice(start, start + opts.limit);
    const more = start + opts.limit < matching.length;
    const lastRow = data.at(-1);
    const result = { data, has_more: more, next_cursor: more && lastRow ? Buffer.from(JSON.stringify([lastRow.data.create_time, lastRow.id])).toString("base64url") : undefined };
    hooks.afterRead?.(calls.length, rows);
    return result;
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
  assert.ok(window.nextCursor);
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

// Messages recorded in the same second: the server breaks the tie by record id, so a timestamp can
// hold more records than a page. Twenty before, fifty at one timestamp, sixty after.
const TIE_TIME = "2026-12-04T12:00:00.000Z";
const at = (n: number) => new Date(Date.UTC(2026, 11, 4, 0, 0, n)).toISOString();
const tied = [
  ...Array.from({ length: 20 }, (_, n) => record(`conv-big:a-before-${String(n).padStart(3, "0")}`, { conversation_id: "conv-big", create_time: at(n), on_current_branch: true })),
  ...Array.from({ length: 50 }, (_, n) => record(`conv-big:b-tie-${String(n).padStart(3, "0")}`, { conversation_id: "conv-big", create_time: TIE_TIME, on_current_branch: true })),
  ...Array.from({ length: 60 }, (_, n) => record(`conv-big:c-after-${String(n).padStart(3, "0")}`, { conversation_id: "conv-big", create_time: new Date(Date.UTC(2026, 11, 4, 13, 0, n)).toISOString(), on_current_branch: true })),
];
const tieId = (n: number) => `conv-big:b-tie-${String(n).padStart(3, "0")}`;

for (const [label, n] of [["in the middle", 25], ["the last", 49], ["near the start", 3]] as const) {
  test(`a message opened from a timestamp shared by fifty others is in its window, ${label}`, async () => {
    const { calls, query } = store(0, tied);
    const window = await loadReadingWindow({ around: { id: tieId(n), orderValue: TIE_TIME }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
    const ids = window.records.map((r) => r.id);
    assert.ok(ids.includes(tieId(n)), "the opened message is on the page");
    assert.equal(new Set(ids).size, ids.length, "no message twice");
    assert.deepEqual(ids, [...ids].sort(), "in the server's order: time, then record id");
    assert.ok(ids.length <= 40, `${ids.length} records`);
    assert.ok(calls.length <= 8, `${calls.length} reads`);
    assert.ok(calls.every((call) => call.limit <= 40));
    assert.equal(window.found, true);
    // Something earlier exists in every case, and the window starts a few before the message.
    assert.equal(window.earlierId, ids[0]);
    assert.ok(ids.indexOf(tieId(n)) <= 12 + 9 || ids[0]?.startsWith("conv-big:b-tie"), "a few messages before it, not the whole timestamp");
  });
}

test("the page after a window around a message in a shared timestamp carries on from the next message", async () => {
  const { query } = store(0, tied);
  const around = { id: tieId(49), orderValue: TIE_TIME };
  const first = await loadReadingWindow({ around, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.ok(first.nextCursor);
  const next = await loadReadingWindow({ bound: TIE_TIME, cursor: first.nextCursor, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  // The next page starts at the message right after the last one shown, with no gap and no repeat.
  const order = [...tied].sort((a, b) => String(a.data.create_time).localeCompare(String(b.data.create_time)) || a.id.localeCompare(b.id)).map((r) => r.id);
  assert.equal(next.records[0]?.id, order[order.indexOf(first.records.at(-1)?.id ?? "") + 1]);
});

// The window never shows more than a page, wherever the opened message falls in what the scan read, and its
// next cursor continues from the last message shown.
for (const n of [0, 12, 26, 27, 28, 39, 40, 49]) {
  test(`a window around message ${n} of fifty at one time is at most a page and its next page starts right after it`, async () => {
    const { query } = store(0, tied);
    const around = { id: tieId(n), orderValue: TIE_TIME };
    const window = await loadReadingWindow({ around, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
    assert.ok(window.records.length <= 40, `${window.records.length} records`);
    assert.ok(window.records.some((r) => r.id === tieId(n)));
    assert.ok(window.nextCursor);
    const next = await loadReadingWindow({ bound: TIE_TIME, cursor: window.nextCursor ?? "", edge: pathEdge, parentKey: "conv-big", query, size: 40 });
    const order = [...tied].sort((a, b) => String(a.data.create_time).localeCompare(String(b.data.create_time)) || a.id.localeCompare(b.id)).map((r) => r.id);
    assert.equal(next.records[0]?.id, order[order.indexOf(window.records.at(-1)?.id ?? "") + 1], "no gap and no repeat");
  });
}

test("a message that is not among the children asked for is reported as not found", async () => {
  const { query } = store(300);
  const window = await loadReadingWindow({
    around: { id: "conv-big:alt-00003", orderValue: new Date(Date.UTC(2026, 11, 4, 0, 0, 3, 500)).toISOString() },
    edge: pathEdge,
    parentKey: "conv-big",
    query,
    size: 40,
  });
  assert.equal(window.found, false);
  assert.deepEqual(window.records, []);
  // The scan ran out of records without finding it: nothing proves it is further in.
  assert.equal(window.far, false);
});

test("a message with no order value opens at the start of its conversation", async () => {
  const { query } = store(100);
  const window = await loadReadingWindow({ around: { id: "conv-big:x", orderValue: null }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(window.records[0]?.id, "conv-big:node-00000");
  assert.equal(window.earlierId, null);
});

test("a later page continues from the server's cursor and offers the earlier page", async () => {
  const { query } = store(300);
  const first = await loadReadingWindow({ edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  const window = await loadReadingWindow({ cursor: first.nextCursor ?? "", edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(window.records[0]?.id, "conv-big:node-00040");
  assert.equal(window.earlierId, "conv-big:node-00040");
  assert.equal(window.records.at(-1)?.id, "conv-big:node-00079");
  assert.equal(window.bound, null);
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
  const next = await loadReadingWindow({ bound: first.bound ?? undefined, cursor: first.nextCursor, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(first.bound, orderValue);
  const last = calls.at(-1);
  assert.deepEqual(last?.range, { create_time: { gte: orderValue } });
  assert.equal(last?.cursor, first.nextCursor);
  assert.equal(next.records[0]?.id, "conv-big:node-00100".replace("00100", String(100 + (first.records.length - 12)).padStart(5, "0")));
});

test("reading-path is read from the manifest and is not a card slot, so no record card changes", () => {
  assert.equal(parseFieldRole("reading-path"), null);
});

test("the kind of a parent is named in the singular for the link back to it", () => {
  assert.equal(singularKind("Your conversations"), "conversation");
  assert.equal(singularKind("Threads"), "thread");
  assert.equal(singularKind("Address"), "address");
  assert.equal(singularKind("Chat"), "chat");
});

test("a message past the scan reads no more, and offers no cursor and no earlier link", async () => {
  const long = Array.from({ length: 400 }, (_, n) => record(`conv-big:b-long-${String(n).padStart(3, "0")}`, { conversation_id: "conv-big", create_time: TIE_TIME, on_current_branch: true }));
  const { calls, query } = store(0, [...tied.slice(0, 20), ...long]);
  const missed = await loadReadingWindow({ around: { id: "conv-big:b-long-399", orderValue: TIE_TIME }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(missed.found, false);
  // The scan stopped at its limit with records left: the message is proven to be further in.
  assert.equal(missed.far, true);
  assert.deepEqual(missed.records, []);
  assert.equal(missed.nextCursor, null);
  assert.equal(missed.earlierId, null);
  assert.ok(calls.length <= 8, `${calls.length} reads`);
});

// Records that arrive or leave while a person reads: the window's records and its next cursor must come from
// the same read, so Next starts right after the last message shown, whatever changed between the reads.
for (const [label, change] of [
  ["a tied record inserted inside the cut", (rows: { id: string; data: Record<string, unknown> }[]) => rows.push(record("conv-big:b-tie-040a", { conversation_id: "conv-big", create_time: TIE_TIME, on_current_branch: true }))],
  ["a record deleted inside the cut", (rows: { id: string; data: Record<string, unknown> }[]) => rows.splice(rows.findIndex((r) => r.id === tieId(40)), 1)],
] as const) {
  test(`${label} between the reads of a window does not make Next repeat or skip a message`, async () => {
    let changed = false;
    const copy = [...tied];
    const { query } = store(0, copy, {
      afterRead: (reads, rows) => {
        // After the scan's second read, before the read that ends the window.
        if (reads === 2 && !changed) {
          changed = true;
          change(rows);
        }
      },
    });
    const around = { id: tieId(30), orderValue: TIE_TIME };
    const window = await loadReadingWindow({ around, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
    assert.ok(changed, "the store changed between the reads");
    assert.ok(window.nextCursor);
    const next = await loadReadingWindow({ bound: TIE_TIME, cursor: window.nextCursor ?? "", edge: pathEdge, parentKey: "conv-big", query, size: 40 });
    const shown = window.records.map((r) => r.id);
    assert.ok(next.records.every((r) => !shown.includes(r.id)), "no repeat");
    // Nothing between the last shown and the first of the next page: the page ends where the next begins.
    const all = store(0, [...tied.filter((r) => label.includes("deleted") ? r.id !== tieId(40) : true), ...(label.includes("inserted") ? [record("conv-big:b-tie-040a", { conversation_id: "conv-big", create_time: TIE_TIME, on_current_branch: true })] : [])]);
    const whole = (await all.query({ filter: { conversation_id: "conv-big", on_current_branch: "true" }, limit: 1000, order: "asc" })).data.map((r) => r.id);
    assert.equal(next.records[0]?.id, whole[whole.indexOf(shown.at(-1) ?? "") + 1], "no skip");
  });
}

test("a window carries the bound it was issued under, and a later page uses it without the opened message", async () => {
  const { calls, query } = store(0, tied);
  const first = await loadReadingWindow({ around: { id: tieId(25), orderValue: TIE_TIME }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(first.bound, TIE_TIME);
  // The opened message is gone and nothing else says what the bound was: the carried value is enough.
  const next = await loadReadingWindow({ bound: first.bound ?? undefined, cursor: first.nextCursor ?? "", edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.deepEqual(calls.at(-1)?.range, { create_time: { gte: TIE_TIME } });
  assert.equal(next.bound, TIE_TIME);
  const plain = await loadReadingWindow({ edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.equal(plain.bound, null);
});

// Mutations between the reads of a cut window must never put a message on the page twice, or leave the page
// claiming a message it does not show.
type Row = { id: string; data: Record<string, unknown> };
const tiedAfterScan = (change: (rows: Row[]) => void) => {
  let changed = false;
  const { query } = store(0, [...tied], {
    afterRead: (reads, rows) => {
      if (reads === 2 && !changed) {
        changed = true;
        change(rows);
      }
    },
  });
  return { changed: () => changed, query };
};

test("a message already read before the boundary that is re-sorted past it is shown once", async () => {
  const { changed, query } = tiedAfterScan((rows) => {
    const moved = rows.find((r) => r.id === tieId(20));
    if (moved) moved.data.create_time = "2026-12-04T12:00:01.000Z";
  });
  const window = await loadReadingWindow({ around: { id: tieId(30), orderValue: TIE_TIME }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
  assert.ok(changed());
  const ids = window.records.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "no message twice");
  assert.ok(window.found && ids.includes(tieId(30)));
});

for (const [label, change] of [
  ["deleted", (rows: Row[]) => void rows.splice(rows.findIndex((r) => r.id === tieId(30)), 1)],
  ["pushed past the end of the window by records inserted before it", (rows: Row[]) => void rows.push(...Array.from({ length: 40 }, (_, n) => record(`conv-big:b-tie-028-${String(n).padStart(2, "0")}`, { conversation_id: "conv-big", create_time: TIE_TIME, on_current_branch: true })))],
] as const) {
  test(`an opened message ${label} while the window is read is reported not found, never as found`, async () => {
    const { changed, query } = tiedAfterScan(change);
    const window = await loadReadingWindow({ around: { id: tieId(30), orderValue: TIE_TIME }, edge: pathEdge, parentKey: "conv-big", query, size: 40 });
    assert.ok(changed());
    assert.equal(window.found, false);
    assert.equal(window.far, false);
    assert.deepEqual(window.records, []);
    assert.equal(window.nextCursor, null);
  });
}

test("a bound is valid for the order field's kind: a date for a date field, a plain string otherwise", () => {
  const dated = readingViewEdge(manifest.streams as never, "conversations");
  assert.ok(dated);
  assert.equal(validReadingBound(dated, "2026-12-04T12:00:00.000Z"), true);
  assert.equal(validReadingBound(dated, "tomorrow-ish"), false);
  assert.equal(validReadingBound(dated, ""), false);
  assert.equal(validReadingBound(dated, undefined), false);
  assert.equal(validReadingBound(dated, "2026-12-04T12:00:00.000Z".repeat(20)), false);
});

test("only the selected body field's Markdown declaration reaches the message", () => {
  const streams = chatgptStreams();
  const messages = streams.find((stream) => stream.name === "messages");
  const properties = messages?.schema?.properties;
  assert.ok(properties?.content && properties.role);
  Object.assign(properties.role, { contentMediaType: "text/markdown" });
  const records = [{ id: "m", data: { content: "*literal*", role: "assistant" } }];
  const literal = readingViewEdge(streams as never, "conversations");
  assert.ok(literal);
  assert.equal(readingEntries(records, literal)[0]?.kind, "message");
  assert.ok(!("markdown" in readingEntries(records, literal)[0]!));
  Object.assign(properties.content, { contentMediaType: "text/markdown" });
  const declared = readingViewEdge(streams as never, "conversations");
  assert.ok(declared);
  assert.equal(readingEntries(records, declared)[0]?.kind === "message" && declared.bodyMarkdown, true);
  assert.equal("markdown" in readingEntries(records, declared)[0]!, true);
});

test("shipped ChatGPT-shaped reading infers strong Markdown only when the body has no declared format", () => {
  const streams = chatgptStreams();
  const messages = streams.find(({ name }) => name === "messages");
  const body = messages?.schema?.properties.content;
  assert.ok(body);
  assert.equal(body.contentMediaType, undefined);
  const records = [
    { id: "formatted", data: { content: "Use **this**:\n```js\nx()\n```", role: "assistant" } },
    { id: "verbatim", data: { content: "a * b and a_c", role: "assistant" } },
  ];
  const inferred = readingViewEdge(streams as never, "conversations");
  assert.ok(inferred);
  const [formatted, verbatim] = readingEntries(records, inferred);
  assert.ok(formatted?.kind === "message" && formatted.markdown === true);
  assert.ok(verbatim?.kind === "message" && verbatim.markdown === undefined);
  body.contentMediaType = "text/plain";
  const declaredPlain = readingViewEdge(streams as never, "conversations");
  assert.ok(declaredPlain);
  const [literal] = readingEntries(records, declaredPlain);
  assert.ok(literal?.kind === "message" && literal.markdown === undefined);
});
