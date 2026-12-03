// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readKindTotal } from "./explore-kind-total.ts";

mock.module("server-only", { namedExports: {} });
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const ok = { metadata: async () => ({ record_count: 1500 }), resolve: async () => ({}), summaryTotal: () => 7 };

test("the count is the stream's own total, or the summary's when the stream gives none", async () => {
  assert.equal(await readKindTotal(ok), 1500);
  assert.equal(await readKindTotal({ ...ok, metadata: async () => ({}) }), 7);
  assert.equal(await readKindTotal({ ...ok, metadata: async () => null, summaryTotal: () => undefined }), null);
});

test("a failed read gives no count instead of an error", async () => {
  assert.equal(await readKindTotal({ ...ok, resolve: async () => { throw new Error("down"); } }), null);
  assert.equal(await readKindTotal({ ...ok, metadata: async () => { throw new Error("down"); } }), null);
  assert.equal(await readKindTotal({ ...ok, resolve: async () => null }), null);
});

test("the filter line, and so the page around the rows, draws while the count is still on its way", async () => {
  const { ExploreScopeLine } = await import("./explore-canvas.tsx");
  const never = new Promise<number | null>(() => {});
  const html = renderToStaticMarkup(<ExploreScopeLine countLine={null} kindTotal={never} onClear={() => {}} scopeWords="Owned games · Steam" />);
  assert.match(html, /Owned games · Steam/);
  assert.doesNotMatch(html, /records/);
});

test("the page does not wait for the count before it draws the rows", () => {
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
  assert.match(page, /const kindTotal =\s*\n\s*onlyConnection && onlyStream && !narrowed\s*\n\s*\? readKindTotal\(/);
  assert.doesNotMatch(page, /await readKindTotal/);
  assert.doesNotMatch(page, /await optionalServerData\(resolveConnectionForRecordsRoute/);
});
