// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { declaredAttachmentsFromMetadata, isContentlessRecord } from "@pdpp/display";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordRow, isMixedFeedRow } from "./explore-presentation.ts";
import { readingEntries, readingViewEdge, type ReadingStream } from "../sources/lib/reading-view.ts";

const source = { connection_id: "chat-1", connector_display_name: "Chat", connector_id: "chat", connector_instance_id: "chat-1", display_name: "Chat", membership_state: "complete" as const, streams: [] };
const message = (files: Record<string, unknown>): ReadingStream => ({
  name: "messages",
  cursor_field: "occurred_at",
  query: { range_filters: { occurred_at: ["gte", "lt"] } },
  relationships: [{ cardinality: "has_one", foreign_key: "conversation_id", name: "conversation", stream: "conversations" }],
  schema: { properties: { id: { type: "string" }, occurred_at: { type: "string", format: "date-time" }, conversation_id: { type: "string" }, role: { type: "string", x_pdpp_role: "actor" }, content: { type: "string", x_pdpp_role: "primary-title" }, summary: { type: "string", x_pdpp_role: "secondary" }, files } },
});
const conversations: ReadingStream = { name: "conversations", schema: { properties: { id: { type: "string" }, title: { type: "string", x_pdpp_role: "primary-title" } } } };
const manifestWith = (files: Record<string, unknown>) => ({ connector_id: "chat", streams: [conversations, message(files)] });
const record = (data: Record<string, unknown>) => ({ connector_id: "chat", connector_instance_id: "chat-1", data: { id: "m", conversation_id: "c1", role: "user", content: "", ...data }, emitted_at: "2026-12-05T10:00:00Z", object: "timeline_record" as const, record_key: "m", stream: "messages" });
const now = Date.parse("2026-12-05T12:00:00Z");
const asList = async (manifest: ReturnType<typeof manifestWith>, data: Record<string, unknown>) => {
  const row = record(data);
  const stream = manifest.streams[1]!;
  // Production browse removes contentless rows before paging. This synthetic
  // boundary uses the same source declaration and shared predicate, then
  // renders the received row through the real presentation adapter.
  if (isContentlessRecord(stream, manifest.streams, row.data)) return { shown: false };
  const [entry] = await presentTimelineRecords([row], [source], { listConnectorManifests: async () => [manifest] } as never);
  assert.ok(entry);
  return { shown: isMixedFeedRow(entry), title: exploreRecordRow(entry, now, 0, "en-US").title };
};
const declaredNames = { type: "array", x_pdpp_role: "attachments", items: { type: "object", properties: { id: { type: "string" }, filename: { type: "string", x_pdpp_role: "primary-title" } } } };
const declaredIds = { type: "array", x_pdpp_role: "attachments" };
const threeNamed = { files: [{ filename: "a" }, { filename: "b" }, { filename: "c" }] };
const threeIds = { files: ["f1", "f2", "f3"] };

test("a message with only files is shown in a list, worded from the names when declared and by count when not", async () => {
  assert.deepEqual(await asList(manifestWith(declaredNames), threeNamed), { shown: true, title: "a, b, and 1 more" });
  assert.deepEqual(await asList(manifestWith(declaredIds), threeIds), { shown: true, title: "3 files" });
  assert.deepEqual(await asList(manifestWith(declaredIds), { files: ["f1"] }), { shown: true, title: "1 file" });
});

test("a file name declared as nullable text still names the file, in a list and in the conversation", async () => {
  const nullable = { type: "array", x_pdpp_role: "attachments", items: { type: "object", properties: { filename: { type: ["string", "null"], x_pdpp_role: "primary-title" } } } };
  assert.deepEqual(await asList(manifestWith(nullable), { files: [{ filename: "report.pdf" }] }), { shown: true, title: "report.pdf" });
  assert.deepEqual(await asList(manifestWith(nullable), { files: [{ filename: "report.pdf" }, { filename: null }] }), { shown: true, title: "report.pdf and 1 more" });
  const notText = { type: "array", x_pdpp_role: "attachments", items: { type: "object", properties: { filename: { type: ["integer", "null"], x_pdpp_role: "primary-title" } } } };
  assert.deepEqual(await asList(manifestWith(notText), { files: [{ filename: "report.pdf" }] }), { shown: true, title: "1 file" });
});

test("files named only in part, or with a null name, are worded from the named ones and the rest counted", async () => {
  const mixed = { files: [{ id: "x", filename: "a" }, { id: "y", filename: null }, { id: "z" }] };
  assert.deepEqual(await asList(manifestWith(declaredNames), mixed), { shown: true, title: "a and 2 more" });
  assert.deepEqual(await asList(manifestWith(declaredNames), { files: [{ id: "x", filename: null }, { id: "y" }] }), { shown: true, title: "2 files" });
});

test("a message with text keeps its text; a text-less one with no attachments role stays out of the list", async () => {
  assert.deepEqual(await asList(manifestWith(declaredIds), { content: "Here it is", ...threeIds }), { shown: true, title: "Here it is" });
  // Same references, but the manifest declares no role for them: nothing says the record has content.
  const unroled = await asList(manifestWith({ type: "array" }), threeIds);
  assert.equal(unroled.shown, false);
  // The role declared, nothing in the list: still empty.
  assert.equal((await asList(manifestWith(declaredIds), { files: [] })).shown, false);
});

test("inside the conversation the same record reads with the same words", () => {
  function read(files: Record<string, unknown>, data: Record<string, unknown>) {
    const edge = readingViewEdge([conversations, message(files)], "conversations");
    assert.ok(edge);
    return readingEntries([{ id: "m", data: { role: "user", content: "", ...data } }], edge);
  }
  const label = (files: Record<string, unknown>, data: Record<string, unknown>) => {
    const [item] = read(files, data);
    assert.ok(item?.kind === "message");
    return item.text;
  };
  assert.equal(label(declaredNames, threeNamed), "a, b, and 1 more");
  assert.equal(label(declaredIds, threeIds), "3 files");
  const nullable = { type: "array", x_pdpp_role: "attachments", items: { type: "object", properties: { filename: { type: ["string", "null"], x_pdpp_role: "primary-title" } } } };
  assert.equal(label(nullable, { files: [{ filename: "report.pdf" }] }), "report.pdf");
  assert.equal(label(declaredNames, { files: [{ filename: "a" }, { id: "y" }] }), "a and 1 more");
  assert.deepEqual(read({ type: "array" }, threeIds), []);
});

test("numeric, link-only and later-line declared text keep the usual feed title and reading text with files", async () => {
  const manifest = manifestWith(declaredNames);
  const edge = readingViewEdge(manifest.streams, "conversations");
  assert.ok(edge);
  const files = [{ filename: "report.pdf" }];
  for (const content of ["42", "123456789", "https://example.test/item", "  \nhttps://example.test/item"]) {
    const withoutFiles = await asList(manifest, { content });
    assert.equal(withoutFiles.shown, true);
    assert.notEqual(withoutFiles.title, "report.pdf");
    assert.deepEqual(await asList(manifest, { content, files }), withoutFiles);
    const [item] = readingEntries([{ id: "m", data: { role: "user", content, files } }], edge);
    assert.ok(item?.kind === "message");
    assert.equal(item.text, content);
  }
  for (const summary of ["42", "https://example.test/item", "  \n42"]) {
    assert.deepEqual(await asList(manifest, { files, summary }), await asList(manifest, { summary }));
  }
  for (const content of ["", " \n\t"]) {
    assert.equal((await asList(manifest, { content })).shown, false);
    assert.deepEqual(await asList(manifest, { content, files }), { shown: true, title: "report.pdf" });
    const [item] = readingEntries([{ id: "m", data: { role: "user", content, files } }], edge);
    assert.ok(item?.kind === "message");
    assert.equal(item.text, "report.pdf");
  }
});

test("only granted attachment metadata can provide file names", () => {
  assert.deepEqual(declaredAttachmentsFromMetadata({
    field_capabilities: {
      hidden: { granted: false, schema: declaredNames },
      allowed: { granted: true, schema: declaredNames },
      nonAttachment: { granted: true, role: "secondary", schema: declaredNames },
    },
  }), [{ field: "allowed", nameKey: "filename" }]);
});
