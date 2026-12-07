// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { parseFeedRole, streamBelongsTo, streamFeedRole, streamTitleFromChild } from "./stream-display.ts";

test("placement defaults use declared containment only, and explicit roles win", () => {
  const child = { name: "body", parent_streams: ["messages"] };
  assert.equal(streamFeedRole(child), "part");
  assert.equal(streamFeedRole({ ...child, display: { feed_role: "row" } }), "row");
  const parent = {
    name: "messages",
    query: { expand: [{ name: "body" }] },
    relationships: [{ name: "body", stream: "body" }],
  };
  assert.equal(streamFeedRole({ name: "body" }, [parent]), "part");
  assert.equal(streamFeedRole({ name: "body" }), "row");
  assert.equal(streamFeedRole({ name: "events", ...{ state_stream: "messages" } }), "row");
  for (const role of ["row", "part", "facet", "account"]) {
    assert.equal(parseFeedRole(role), role);
  }
  assert.throws(() => parseFeedRole("hidden"), /feed_role/u);
});

test("self references and pure cycles remain rows, while a cycle with a parent is a part", () => {
  const self = {
    name: "messages",
    parent_streams: ["messages"],
    query: { expand: [{ name: "same" }] },
    relationships: [{ name: "same", stream: "messages" }],
  };
  assert.equal(streamFeedRole(self, [self]), "row");
  const a = { name: "a", parent_streams: ["b"] };
  const b = { name: "b", parent_streams: ["a"] };
  assert.equal(streamFeedRole(a, [a, b]), "row");
  assert.equal(streamFeedRole(b, [a, b]), "row");
  const rooted = { ...b, parent_streams: ["a", "root"] };
  assert.equal(streamFeedRole(a, [a, rooted, { name: "root" }]), "part");
  assert.equal(streamFeedRole(rooted, [a, rooted]), "part");
  assert.equal(streamFeedRole({ ...a, display: { feed_role: "row" } }, [a, rooted]), "row");
  const x = { name: "x", query: { expand: [{ name: "y" }] }, relationships: [{ name: "y", stream: "y" }] };
  const y = { name: "y", query: { expand: [{ name: "x" }] }, relationships: [{ name: "x", stream: "x" }] };
  assert.equal(streamFeedRole(x, [x, y]), "row");
  assert.equal(streamFeedRole(y, [x, y]), "row");
  assert.equal(streamFeedRole({ name: "child", parent_streams: ["a"] }, [a, b]), "part");
});

// Shapes copied from real manifests: ChatGPT messages carry their own conversation key;
// Gmail messages declare their bodies, whose key sits on the body.
const prop = (role?: string) => (role ? { type: "string", x_pdpp_role: role } : { type: "string" });
const conversations = { name: "conversations", schema: { properties: { id: prop(), title: prop("primary-title") } } };
const chatMessages = {
  name: "messages",
  cursor_field: "create_time",
  relationships: [
    { name: "conversation", stream: "conversations", foreign_key: "conversation_id", cardinality: "has_one" },
  ],
  schema: { properties: { id: prop(), conversation_id: prop(), content: prop("primary-title"), role: prop("actor") } },
};
const mailBodies = {
  name: "message_bodies",
  schema: { properties: { message_id: prop(), body_text: prop("primary-title") } },
};
const mailMessages = {
  name: "messages",
  relationships: [
    { name: "message_bodies", stream: "message_bodies", foreign_key: "message_id", cardinality: "has_one" },
  ],
  schema: { properties: { id: prop(), thread_id: prop(), subject: prop("primary-title") } },
};

test("a stream belongs to a parent only when its own key points at it", () => {
  assert.deepEqual(streamBelongsTo(chatMessages, [conversations, chatMessages]), [
    { foreignKey: "conversation_id", parent: "conversations" },
  ]);
  // The key is on the target, so the target is the child, not the parent.
  assert.deepEqual(streamBelongsTo(mailMessages, [mailMessages, mailBodies]), []);
  // A key on both sides says nothing about direction.
  const both = { ...mailBodies, schema: { properties: { message_id: prop() } } };
  assert.deepEqual(streamBelongsTo({ ...mailMessages, schema: { properties: { message_id: prop() } } }, [both]), []);
  assert.deepEqual(streamBelongsTo({ name: "alone" }, []), []);
  // A relationship to a stream the manifest does not declare is not a parent.
  assert.deepEqual(streamBelongsTo(chatMessages, [chatMessages]), []);
});

test("a titled stream takes an empty title from its first titled child, through a declared relationship", () => {
  assert.deepEqual(streamTitleFromChild(conversations, [conversations, chatMessages]), {
    foreignKey: "conversation_id",
    orderField: "create_time",
    stream: "messages",
    titleField: "content",
  });
  assert.equal(streamTitleFromChild(conversations, [conversations]), undefined);
  // The parent must declare a title of its own, or there is no gap to fill.
  const untitled = { name: "conversations", schema: { properties: { id: prop() } } };
  assert.equal(streamTitleFromChild(untitled, [untitled, chatMessages]), undefined);
  // Gmail today: messages declare no thread relationship, so a thread has no child to borrow from.
  const threads = { name: "threads", schema: { properties: { id: prop(), subject: prop("primary-title") } } };
  assert.equal(streamTitleFromChild(threads, [threads, mailMessages, mailBodies]), undefined);
  const withThread = {
    ...mailMessages,
    relationships: [
      ...mailMessages.relationships,
      { name: "thread", stream: "threads", foreign_key: "thread_id", cardinality: "has_one" },
    ],
  };
  assert.deepEqual(streamTitleFromChild(threads, [threads, withThread, mailBodies]), {
    foreignKey: "thread_id",
    stream: "messages",
    titleField: "subject",
  });
});

test("manifest singular labels are optional, nonblank strings", async () => {
  const streamDisplay = await import("./stream-display.ts");
  assert.equal(streamDisplay.parseStreamSingularLabel?.("Calendar entry"), "Calendar entry");
  assert.equal(streamDisplay.parseStreamSingularLabel?.(undefined), undefined);
  for (const value of [null, 0, {}, "", "  "]) {
    assert.throws(() => streamDisplay.parseStreamSingularLabel?.(value), /display\.singular_label/u);
  }
});
