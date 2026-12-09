// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { exploreRestartHref, hasFeedPosition, isStaleExploreCursorError } from "./explore-cursor-restart.ts";

const envelope = (code: string) => JSON.stringify({ error: { code, message: "m", type: "invalid_request_error" } });

test("only the server's typed invalid_cursor refusal counts as a stale position", () => {
  assert.equal(isStaleExploreCursorError({ bodyText: envelope("invalid_cursor"), status: 400 }), true);
  assert.equal(isStaleExploreCursorError(Object.assign(new Error("x"), { code: "invalid_cursor" })), true);
  assert.equal(isStaleExploreCursorError({ bodyText: envelope("invalid_request"), status: 400 }), false, "another 400");
  assert.equal(isStaleExploreCursorError({ bodyText: envelope("invalid_cursor"), status: 500 }), false, "not a refusal");
  assert.equal(isStaleExploreCursorError({ bodyText: "not json", status: 400 }), false);
  assert.equal(isStaleExploreCursorError({ bodyText: "null", status: 400 }), false);
  assert.equal(isStaleExploreCursorError({ bodyText: JSON.stringify({ error: "invalid_cursor" }), status: 400 }), true, "the bare form of the envelope");
  assert.equal(isStaleExploreCursorError(new Error("invalid_cursor")), false, "words are not a code");
  assert.equal(isStaleExploreCursorError({ body: envelope("invalid_cursor"), status: 400 }), true, "the source record list's client keeps it as body");
  assert.equal(isStaleExploreCursorError({ body: envelope("invalid_cursor"), status: 500 }), false);
  assert.equal(isStaleExploreCursorError(null), false);
  assert.equal(isStaleExploreCursorError("invalid_cursor"), false);
});

test("a feed position is any of the three position params, set", () => {
  assert.equal(hasFeedPosition({}), false);
  assert.equal(hasFeedPosition({ cursors: "", q: "a" }), false);
  assert.equal(hasFeedPosition({ cursors: "a" }), true);
  assert.equal(hasFeedPosition({ ucursors: ["a"] }), true);
  assert.equal(hasFeedPosition({ anchor: "2026-12-01T00:00:00Z" }), true);
  assert.equal(hasFeedPosition({ cursors: [] }), false);
});

test("the restart URL keeps every other param, repeated ones and encoded values included", () => {
  const href = exploreRestartHref("/explore", {
    anchor: "a",
    connection: ["c1", "c 2"],
    cursors: "x,y",
    order: "oldest",
    q: "a&b=c",
    restarted: "1",
    ucursors: ["u"],
    undefinedParam: undefined,
  });
  const url = new URL(href, "http://console.test");
  assert.equal(url.pathname, "/explore");
  assert.deepEqual([...url.searchParams.keys()].sort(), ["connection", "connection", "order", "q", "restarted"]);
  assert.deepEqual(url.searchParams.getAll("connection"), ["c1", "c 2"]);
  assert.equal(url.searchParams.get("q"), "a&b=c");
  assert.equal(url.searchParams.get("restarted"), "1");
});
