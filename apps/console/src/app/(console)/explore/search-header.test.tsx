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

async function header(descriptor: unknown) {
  const { SearchHeader } = await import("./explore-canvas.tsx");
  return renderToStaticMarkup(<SearchHeader data={{ descriptor } as unknown as RecordsExplorerData} shown={5} />);
}

test("a search says how many results it shows and offers no other order, because the server has none", async () => {
  for (const descriptor of [
    { completeness: "bounded_sample", cursor: null, has_more: false, kind: "relevance_bounded", ordering: "relevance", total: 40 },
    { completeness: "pageable", cursor: null, has_more: false, kind: "keyword_pageable", ordering: "relevance" },
  ]) {
    const html = await header(descriptor);
    assert.match(html, /5/);
    assert.doesNotMatch(html, /<a |Sort|[Nn]ewest first/);
  }
});

const rec = (recordId: string, connectionId = "c1") => ({ connectionId, connectorId: "x", recordId, stream: "s" });

test("a pasted id matches one record anywhere in the result set, not just the visible rows", () => {
  assert.equal(exactRecordMatchHref("/data-sources", "r2", [rec("r1"), rec("r2")]), "/data-sources/c1/s/r2");
});

test("an id that is absent or ambiguous has no direct match (the id search takes over)", () => {
  assert.equal(exactRecordMatchHref("/data-sources", "r9", [rec("r1")]), null);
  assert.equal(exactRecordMatchHref("/data-sources", "r1", [rec("r1", "c1"), rec("r1", "c2")]), null);
});
