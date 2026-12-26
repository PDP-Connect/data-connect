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

async function header(descriptor: unknown, rest: Partial<RecordsExplorerData> = {}) {
  const { SearchHeader } = await import("./explore-canvas.tsx");
  return renderToStaticMarkup(<SearchHeader buildSortHref={(newestFirst) => `/explore?q=rent${newestFirst ? "&search_sort=recent" : ""}`} data={{ descriptor, ...rest } as unknown as RecordsExplorerData} shown={5} />);
}

test("a search says how many results it shows and which order it has", async () => {
  for (const descriptor of [
    { completeness: "bounded_sample", cursor: null, has_more: false, kind: "relevance_bounded", ordering: "relevance", total: 40 },
    { completeness: "pageable", cursor: null, has_more: false, kind: "keyword_pageable", ordering: "relevance" },
  ]) {
    const html = await header(descriptor);
    assert.match(html, /5/);
    assert.match(html, /aria-label="Sort: Best match"/);
  }
  const byDate = { completeness: "pageable", cursor: "c", has_more: true, kind: "keyword_pageable", ordering: "time" };
  const html = await header(byDate, { wordSearch: { cursor: "c", hasMore: true, searchedBackTo: null, tookMs: 1 } });
  assert.match(html, /5 or more results/);
  assert.match(html, /aria-label="Sort: Newest first"/);
});

test("a search that is not done says how far back it got, and never that nothing matched", async () => {
  const { SearchBackNotice } = await import("./explore-canvas.tsx");
  const notice = (phase: "failed" | "idle" | "searching" | "stopped") =>
    renderToStaticMarkup(<SearchBackNotice backTo="March 2024" onResume={() => {}} onStop={() => {}} phase={phase} />);
  assert.match(notice("searching"), /Searching back, now at March 2024.*Stop/s);
  assert.match(notice("stopped"), /Searched back to March 2024\..*Search further back/s);
  assert.match(notice("failed"), /stopped because of a problem\. Searched back to March 2024\..*Search further back/s);
  assert.equal(notice("idle"), "");
});

const rec = (recordId: string, connectionId = "c1") => ({ connectionId, connectorId: "x", recordId, stream: "s" });

test("a pasted id matches one record anywhere in the result set, not just the visible rows", () => {
  assert.equal(exactRecordMatchHref("/data-sources", "r2", [rec("r1"), rec("r2")]), "/data-sources/c1/s/r2");
});

test("an id that is absent or ambiguous has no direct match (the id search takes over)", () => {
  assert.equal(exactRecordMatchHref("/data-sources", "r9", [rec("r1")]), null);
  assert.equal(exactRecordMatchHref("/data-sources", "r1", [rec("r1", "c1"), rec("r1", "c2")]), null);
});
