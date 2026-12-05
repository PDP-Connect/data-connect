// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordRow, isMixedFeedRow } from "./explore-presentation.ts";
import { presentPartRow } from "../sources/[connector]/[stream]/[recordKey]/record-parts.ts";

const source = { connection_id: "chat-1", connector_display_name: "Chat", connector_id: "chat", connector_instance_id: "chat-1", display_name: "Chat", membership_state: "complete" as const, streams: [] };
const message = (extra: Record<string, unknown>, files: Record<string, unknown>) => ({
  name: "messages",
  relationships: [{ cardinality: "has_one", foreign_key: "conversation_id", name: "conversation", stream: "conversations" }],
  schema: { properties: { id: { type: "string" }, conversation_id: { type: "string" }, role: { type: "string", x_pdpp_role: "actor" }, content: { type: "string", x_pdpp_role: "primary-title" }, ...extra, files } },
});
const conversations = { name: "conversations", schema: { properties: { id: { type: "string" }, title: { type: "string", x_pdpp_role: "primary-title" } } } };
const manifestWith = (files: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ connector_id: "chat", streams: [conversations, message(extra, files)] });
const record = (data: Record<string, unknown>) => ({ connector_id: "chat", connector_instance_id: "chat-1", data: { id: "m", conversation_id: "c1", role: "user", content: "", ...data }, emitted_at: "2026-12-05T10:00:00Z", object: "timeline_record" as const, record_key: "m", stream: "messages" });
const asList = async (manifest: unknown, data: Record<string, unknown>) => {
  const [entry] = await presentTimelineRecords([record(data)], [source], { listConnectorManifests: async () => [manifest] } as never);
  return { shown: isMixedFeedRow(entry!), title: exploreRecordRow(entry!).title };
};
const declaredNames = { type: "array", x_pdpp_role: "attachments", items: { type: "object", properties: { id: { type: "string" }, filename: { type: "string", x_pdpp_role: "primary-title" } } } };
const declaredIds = { type: "array", x_pdpp_role: "attachments" };
const threeNamed = { files: [{ filename: "a" }, { filename: "b" }, { filename: "c" }] };
const threeIds = { files: ["f1", "f2", "f3"] };

test("a message with only files is shown in a list, worded from the names when declared and by count when not", async () => {
  assert.deepEqual(await asList(manifestWith(declaredNames), threeNamed), { shown: true, title: "a, b and 1 more" });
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
  const part = (files: Record<string, unknown>, data: Record<string, unknown>) =>
    presentPartRow({
      child: { data: { id: "m", conversation_id: "c1", role: "user", content: "", ...data }, emitted_at: "2026-12-05T10:00:00Z", id: "m" } as never,
      connectionDisplayName: "Chat",
      connectionId: "chat-1",
      connectorId: "chat",
      metadata: { field_capabilities: Object.fromEntries(Object.entries(message({}, files).schema.properties).map(([name, schema]) => [name, { granted: true, role: (schema as { x_pdpp_role?: string }).x_pdpp_role, schema, type: (schema as { x_pdpp_type?: string }).x_pdpp_type }])) } as never,
      stream: "messages",
    });
  assert.equal(exploreRecordRow(part(declaredNames, threeNamed)).title, "a, b and 1 more");
  assert.equal(exploreRecordRow(part(declaredIds, threeIds)).title, "3 files");
  const nullable = { type: "array", x_pdpp_role: "attachments", items: { type: "object", properties: { filename: { type: ["string", "null"], x_pdpp_role: "primary-title" } } } };
  assert.equal(exploreRecordRow(part(nullable, { files: [{ filename: "report.pdf" }] })).title, "report.pdf");
  assert.equal(exploreRecordRow(part(declaredNames, { files: [{ filename: "a" }, { id: "y" }] })).title, "a and 1 more");
  assert.equal(exploreRecordRow(part({ type: "array" }, threeIds)).title.startsWith("Message from"), true, "no role: not worded as files");
});
