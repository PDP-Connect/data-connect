// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The kind filter must reach FeedDays both ways: with NO kind chosen, repeated
// date-fallback records still fold into one run row; with ONE kind chosen, every
// record keeps its own row (7a8258edef: "show every record of one kind as its
// own row"). The page derives kindChosen from data.selectedStreams and passes it
// through ExploreRowContext; these renders pin that wiring end to end.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", {
  namedExports: {
    usePathname: () => "/explore",
    useRouter: () => ({ prefetch: () => undefined, push: () => undefined, refresh: () => undefined, replace: () => undefined }),
    useSearchParams: () => new URLSearchParams(),
  },
});
(globalThis as Record<string, unknown>).React = React;

// Two records with no human title text: both would read "Message from <date>",
// so a mixed feed folds them into one run row (groupDateFallbackRuns).
function untitledRecord(recordId: string, displayAt: string) {
  return {
    connectionDisplayName: "ChatGPT work profile",
    connectionId: "cin_demo_chatgpt_work",
    connectorId: "chatgpt",
    displayAt,
    displayIsSemantic: true,
    kind: "generic",
    preview: {
      fields: [{ label: "Score", name: "score", value: "892" }],
      kind: "generic",
    },
    recordId,
    stream: "messages",
  };
}

const FEED = [
  untitledRecord("msg_a", "2026-07-01T10:00:00.000Z"),
  untitledRecord("msg_b", "2026-07-01T09:00:00.000Z"),
];

async function render(selectedStreams: string[]) {
  const { ExploreCanvas } = await import("./explore-canvas.tsx");
  const { buildExploreDemoData } = await import("./explore-demo-data.ts");
  const base = buildExploreDemoData("results");
  const data = { ...base, feed: FEED, selectedStreams, upcoming: [], upcomingTotal: 0 };
  return renderToStaticMarkup(
    createElement(ExploreCanvas, {
      data: data as never,
      explorePath: "/explore",
      order: "newest",
      peekRelationships: null,
      recordsBasePath: "/records",
    })
  );
}

test("no kind filter is active: the repeated date-fallback records fold into one run row", async () => {
  const html = await render([]);
  assert.match(html, /rr-g-run/, "the folded run row renders when no kind is chosen");
  assert.match(html, /2 messages from ChatGPT work profile/, "the run row carries the group label");
});

test("source facets start closed even for included sources, with a separate account and named exclusion", async () => {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  const id = "amazon-account";
  const label = "Amazon - family@example.test";
  const html = renderToStaticMarkup(createElement(ConnectionFacets, {
    connectorIcons: {},
    connections: [{ connectionId: id, connectorId: "amazon", displayName: label, streams: ["orders"] }],
    groups: [{
      connectionId: id,
      connectorId: "amazon",
      displayName: label,
      loadedTotal: 3,
      streams: [{ excluded: false, loadedCount: 3, selected: true, stream: "orders" }],
    }],
    selected: [id],
    excluded: [],
    sourceTotal: { connectionId: id, total: 3 },
    onToggle: () => undefined,
    onToggleExclude: () => undefined,
    onToggleStream: () => undefined,
    onToggleExcludeStream: () => undefined,
  }));
  assert.match(html, /rr-x-facet__account">family@example\.test</u);
  assert.match(html, /title="Amazon - family@example\.test"/u);
  assert.match(html, /title="Exclude Amazon - family@example\.test"/u);
  assert.match(html, /aria-expanded="false" aria-label="Show types of data for Amazon/u);
  assert.doesNotMatch(html, /rr-x-source-group/u);
});

test("one kind is chosen: FeedDays receives kindChosen and every record keeps its own row", async () => {
  const html = await render(["messages"]);
  assert.doesNotMatch(html, /rr-g-run/, "a chosen kind never folds records behind a run row");
  assert.doesNotMatch(html, /Show them/, "the run row's open affordance is gone");
  // Both records render as individual rows — the run row's own row plus two
  // singles would mean the fold came back; exactly two means none did.
  assert.equal(html.match(/rr-g-record-name/g)?.length, 2, "each record renders its own row");
});