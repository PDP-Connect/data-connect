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
  assert.throws(() => parseFeedRole("hidden"), /feed_role/);
});
