// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadReadingWindow, readingEntries, readingParentOf, readingViewEdge, type ReadingQuery, type ReadingStream } from "./reading-view.ts";

const shipped = JSON.parse(readFileSync(new URL(
  "../../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json",
  import.meta.url,
), "utf8")) as { streams: ReadingStream[] };

const streams = shipped.streams.map(stream => stream.name === "messages" ? {
  ...stream,
  relationships: [...(stream.relationships ?? []), { name: "thread", stream: "threads", foreign_key: "thread_id", cardinality: "has_one" }],
} : stream);

const message = (id: string, received_at: string, subject: string) => ({
  id, data: { id, thread_id: "fixture-thread", received_at, subject, from_name: "Fixture Sender" },
});

test("the proposed Gmail thread relation reads the shipped message kind in received-time order", async () => {
  assert.equal(readingViewEdge(shipped.streams, "threads"), null);
  const edge = readingViewEdge(streams, "threads");
  assert.ok(edge);
  assert.deepEqual(
    { actor: edge.actorField, text: edge.bodyField, stream: edge.childStream, order: edge.orderField, foreignKey: edge.foreignKey },
    { actor: "from_name", text: "subject", stream: "messages", order: "received_at", foreignKey: "thread_id" },
  );

  const older = message("older", "2026-12-01T11:00:00.000Z", "First message");
  const newer = message("newer", "2026-12-01T12:00:00.000Z", "Next message");
  const other = { ...newer, id: "other", data: { ...newer.data, thread_id: "other-thread" } };
  const query: ReadingQuery = async ({ filter, limit, order }) => {
    assert.deepEqual(filter, { thread_id: "fixture-thread" });
    assert.equal(order, "asc");
    const data = [newer, other, older].filter(row => row.data.thread_id === filter.thread_id)
      .sort((a, b) => a.data.received_at.localeCompare(b.data.received_at));
    return { data: data.slice(0, limit), has_more: data.length > limit };
  };
  const window = await loadReadingWindow({ edge, parentKey: "fixture-thread", query });
  assert.deepEqual(readingEntries(window.records, edge), [
    { by: { name: "Fixture Sender", who: "other" }, eventAt: older.data.received_at, id: "older", kind: "message", text: "First message" },
    { by: { name: "Fixture Sender", who: "other" }, eventAt: newer.data.received_at, id: "newer", kind: "message", text: "Next message" },
  ]);
  assert.equal(readingEntries([older], edge).length, 1);
});

test("a Gmail message without a subject stays on its own page and the body stream is not a reading edge", () => {
  const blank = message("blank", "2026-12-01T11:00:00.000Z", "");
  const shown = { ...blank.data, subject: "One subject" };
  const parent = { parentKey: "fixture-thread", parentStream: "threads" };
  assert.deepEqual(readingParentOf(streams, "messages", blank.data), { ...parent, readable: false });
  assert.deepEqual(readingParentOf(streams, "messages", shown), { ...parent, readable: true });
  assert.equal(readingViewEdge(streams, "messages"), null, "message_bodies has no reading cursor or actor role");
});
