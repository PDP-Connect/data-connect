// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { loadHomeSourcePages } from "./home-source-pages.ts";

const page = (items: string[], next?: string) => ({
  object: "list" as const, data: items, has_more: next !== undefined, ...(next !== undefined ? { next_cursor: next } : {}),
});
const pages: Record<string, ReturnType<typeof page>> = {
  first: page(["a"], "two"), two: page(["b-needs-you"], "three"), three: page(["c"]),
};
const fetchByCursor = async ({ cursor }: { cursor?: string }) => pages[cursor ?? "first"]!;

test("every page is read, so a source on a later page is counted", async () => {
  const result = await loadHomeSourcePages({ cursor: undefined }, fetchByCursor);
  assert.equal(result.kind, "ok");
  if (result.kind !== "ok") return;
  assert.deepEqual(result.items, ["a", "b-needs-you", "c"]);
  assert.equal(result.hasMore, false);
});

test("the page cap leaves the read incomplete instead of pretending it is whole", async () => {
  const result = await loadHomeSourcePages({ cursor: undefined }, fetchByCursor, 2);
  assert.ok(result.kind === "ok" && result.hasMore && result.items.length === 2);
});

test("a later page that fails leaves what was read, marked incomplete; a failed first page is an error", async () => {
  const flaky = async ({ cursor }: { cursor?: string }) => {
    if (cursor === "two") throw new Error("down");
    return pages[cursor ?? "first"]!;
  };
  const partial = await loadHomeSourcePages({ cursor: undefined }, flaky);
  assert.ok(partial.kind === "ok" && partial.hasMore && partial.items.length === 1);
  const failed = await loadHomeSourcePages({ cursor: undefined }, async () => { throw new Error("down"); });
  assert.equal(failed.kind, "error");
});
