// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
test("Explore opens ordinary record rows without a Details fold or boxed chevron", () => {
  const source = read("./explore/explore-canvas.tsx");
  assert.ok(source.includes("return <RecordRow entry={entry} now={useExploreNow()} />"));
  assert.ok(!source.includes("<summary>Details</summary>"));
  assert.ok(!source.includes('aria-label="Show filter chips"'));
});

test("source list uses the shared row and breadcrumb keeps at most two steps", () => {
  assert.ok(read("./sources/sources-view.tsx").includes("<Row href={instance.detailHref}"));
  assert.ok(read("./components/page-kinds.tsx").includes("items.slice(-2).map"));
});
