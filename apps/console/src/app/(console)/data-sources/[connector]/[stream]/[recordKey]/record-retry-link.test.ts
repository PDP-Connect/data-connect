// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The "Can't open this right now." retry page must return the person to the
 * same place they were reading, not the top of the record. The Try again link
 * therefore carries the reading position the page arrived with (`around`,
 * `cursor`, `from`, `own`, and `technical`) into the retry URL.
 *
 * These are unit tests for the pure link builder, so no page render is needed.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { recordRetryHref } from "./record-retry-link.ts";

const PATH = "/data-sources/chatgpt/conversations/conv-big";

test("a retry link with no query is the bare record path", () => {
  assert.equal(recordRetryHref(PATH), PATH);
  assert.equal(recordRetryHref(PATH, undefined), PATH);
  assert.equal(recordRetryHref(PATH, {}), PATH);
});

test("a retry link carries technical only when present", () => {
  assert.equal(recordRetryHref(PATH, { technical: "1" }), `${PATH}?technical=1`);
  assert.equal(recordRetryHref(PATH, { around: "abc" }), `${PATH}?around=abc`);
});

test("a retry link carries every known key in a stable order", () => {
  const query = { technical: "1", around: "abc", cursor: "def", from: "ghi", own: "1" };
  assert.equal(
    recordRetryHref(PATH, query),
    `${PATH}?technical=1&around=abc&cursor=def&from=ghi&own=1`
  );
});

test("a retry link omits absent keys and keeps the ones present", () => {
  assert.equal(
    recordRetryHref(PATH, { around: "abc", own: "1" }),
    `${PATH}?around=abc&own=1`
  );
  assert.equal(
    recordRetryHref(PATH, { cursor: "xyz", from: "bound" }),
    `${PATH}?cursor=xyz&from=bound`
  );
});

test("a retry link URL-encodes values that need it", () => {
  assert.equal(
    recordRetryHref(PATH, { around: "a b&c=d", cursor: "x/y+z" }),
    `${PATH}?around=a%20b%26c%3Dd&cursor=x%2Fy%2Bz`
  );
});

test("a retry link ignores unknown keys", () => {
  assert.equal(
    recordRetryHref(PATH, { around: "abc", technical: "1", surprise: "x" } as Parameters<typeof recordRetryHref>[1]),
    `${PATH}?technical=1&around=abc`
  );
});

test("the retry keeps either end-to-start reading link", () => {
  assert.equal(recordRetryHref(PATH, { start: "1" }), `${PATH}?start=1`);
  assert.equal(recordRetryHref(PATH, { before: "older/page" }), `${PATH}?before=older%2Fpage`);
});
