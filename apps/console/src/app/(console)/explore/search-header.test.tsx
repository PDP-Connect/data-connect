// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RecordsExplorerData } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { exactRecordMatchHref } from "./explore-control-state.ts";

mock.module("server-only", { namedExports: {} });
(globalThis as typeof globalThis & { React: typeof React }).React = React;

async function header(descriptor: unknown, searchSort: "relevance" | "recent" = "relevance") {
  const { SearchHeader } = await import("./explore-canvas.tsx");
  const data = { descriptor, searchSort } as unknown as RecordsExplorerData;
  return renderToStaticMarkup(<SearchHeader buildSearchSortHref={(sort) => `/explore?q=a&sort=${sort}`} data={data} shown={5} />);
}

test("a relevance-bounded set offers no newest-first sort, only a quiet link to the chronological list", async () => {
  const html = await header({ completeness: "bounded_sample", cursor: null, has_more: false, kind: "relevance_bounded", ordering: "relevance", total: 40 });
  assert.doesNotMatch(html, /Newest first<\/span>/);
  assert.doesNotMatch(html, /aria-label="Sort:/);
  assert.match(html, /<a href="\/explore\?q=a&amp;sort=recent">Browse matching records, newest first<\/a>/);
});

test("a time-ordered set keeps the sort pill", async () => {
  const html = await header({ completeness: "pageable", cursor: null, has_more: false, kind: "keyword_pageable", ordering: "time" }, "recent");
  assert.match(html, /aria-label="Sort: Newest first"/);
  assert.doesNotMatch(html, /Browse matching records/);
});

const rec = (recordId: string, connectionId = "c1") => ({ connectionId, connectorId: "x", recordId, stream: "s" });

test("a pasted id matches one record anywhere in the result set, not just the visible rows", () => {
  assert.equal(exactRecordMatchHref("/data-sources", "r2", [rec("r1"), rec("r2")]), "/data-sources/c1/s/r2");
});

test("an id that is absent or ambiguous has no direct match (the id search takes over)", () => {
  assert.equal(exactRecordMatchHref("/data-sources", "r9", [rec("r1")]), null);
  assert.equal(exactRecordMatchHref("/data-sources", "r1", [rec("r1", "c1"), rec("r1", "c2")]), null);
});
