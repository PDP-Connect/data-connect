// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { parseFeedRole, streamFeedRole } from "./stream-display.ts";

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
