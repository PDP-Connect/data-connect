// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { declaredIdentifiers, fieldPlacement, yesNo, yesNoLabel } from "./reading-details.ts";

const identifiers = declaredIdentifiers({ primary_key: ["id"], relationships: [{ cardinality: "has_one", foreign_key: "conversation_id", stream: "conversations" }] });
const kind = (name: string, value: unknown, extra: { schema?: unknown; role?: string; label?: string; leftoverIsTechnical?: boolean } = {}) => fieldPlacement({ identifiers, leftoverIsTechnical: true, name, value, ...extra });

test("an identifier is what the manifest declares one to be: its primary key, a relationship's foreign key, or a uuid format", () => {
  assert.deepEqual([...identifiers].sort(), ["conversation_id", "id"]);
  assert.equal(kind("conversation_id", "conv-1", { label: "Conversation" }), "technical");
  assert.equal(kind("token", "3f2c9a10-0000-4000-8000-000000000000", { schema: { format: "uuid" }, label: "Token" }), "technical");
  // Never from the value's shape alone: a uuid-looking string in a labelled plain field is plain.
  assert.equal(kind("note", "3f2c9a10-0000-4000-8000-000000000000", { label: "Note" }), "plain");
});

test("an object, a list of objects or JSON is technical, labelled or not", () => {
  assert.equal(kind("model_counts", { a: 1 }, { label: "Counts" }), "technical");
  assert.equal(kind("parts", [{ a: 1 }], { label: "Parts" }), "technical");
  assert.equal(kind("payload", "{}", { schema: { contentMediaType: "application/json" }, label: "Payload" }), "technical");
});

test("a yes or no value reads Yes or No with its label without a leading Is, labelled or not", () => {
  assert.equal(kind("is_archived", false), "yes-no");
  assert.equal(kind("starred", true, { label: "Starred" }), "yes-no");
  assert.equal(yesNo(true), "Yes");
  assert.equal(yesNo(false), "No");
  assert.equal(yesNoLabel("Is archived"), "Archived");
  assert.equal(yesNoLabel("Archived"), "Archived");
  assert.equal(yesNoLabel("Island"), "Island");
  assert.equal(yesNoLabel("Is"), "Is");
});

test("a date stays in the details, labelled or not", () => {
  assert.equal(kind("create_time", "2026-12-04T00:00:00Z", { schema: { format: "date-time" } }), "plain");
  assert.equal(kind("due", "2026-12-04", { schema: { format: "date" } }), "plain");
  assert.equal(kind("seen", "2026-12-04T00:00:00Z", { role: "event-time" }), "plain");
});

test("a plain value the manifest labels is plain; one it does not label is technical", () => {
  assert.equal(kind("size", 12, { label: "Size" }), "plain");
  assert.equal(kind("message_count_on_current_branch", 5000), "technical");
  assert.equal(kind("current_node", "43ec1ea4-8b7e", {}), "technical");
});

test("a list of plain values is read as it is; a list holding objects is technical", () => {
  assert.equal(kind("labels", ["bug", "ui"]), "technical", "unlabelled leftover on a page read elsewhere");
  assert.equal(kind("labels", ["bug", "ui"], { leftoverIsTechnical: false }), "plain");
  assert.equal(kind("labels", ["bug", "ui"], { label: "Labels" }), "plain");
  assert.equal(kind("subtransactions", [{ amount: 1 }], { leftoverIsTechnical: false }), "technical");
});

test("on a page whose fields are its content, an unlabelled plain value stays; ids, objects and uuids still do not", () => {
  const content = { leftoverIsTechnical: false };
  assert.equal(kind("amount", 12, content), "plain");
  assert.equal(kind("merchant", "Corner Cafe", content), "plain");
  assert.equal(kind("conversation_id", "c-1", content), "technical");
  assert.equal(kind("creator", { name: "A" }, content), "technical");
  assert.equal(kind("done", false, content), "yes-no");
});
