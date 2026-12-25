// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The kind filter must reach FeedDays both ways: with NO kind chosen, repeated
// date-fallback records still fold into one run row; with ONE kind chosen, every
// record keeps its own row (7a8258edef: "show every record of one kind as its
// own row"). The page derives kindChosen from data.selectedStreams and passes it
// through ExploreRowContext; these renders pin that wiring end to end.
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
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
function untitledRecord(recordId: string, displayAt: string): ExplorerFeedEntry {
  return {
    connectionDisplayName: "ChatGPT work profile",
    connectionId: "cin_demo_chatgpt_work",
    connectorId: "chatgpt",
    displayAt,
    displayIsSemantic: true,
    emittedAt: displayAt,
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

type DemoData = ReturnType<typeof import("./explore-demo-data.ts")["buildExploreDemoData"]>;

async function render(selectedStreams: string[], overrides: Partial<DemoData> = {}, kindTotal?: Promise<number>) {
  const { ExploreCanvas } = await import("./explore-canvas.tsx");
  const { buildExploreDemoData } = await import("./explore-demo-data.ts");
  const base = buildExploreDemoData("results");
  const data = { ...base, feed: FEED, selectedStreams, upcoming: [], upcomingTotal: 0, ...overrides };
  return renderToStaticMarkup(
    createElement(ExploreCanvas, {
      data,
      kindTotal: kindTotal ?? null,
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

test("an Explore record names its device account even when it is the only account", async () => {
  const { JSDOM } = await import("jsdom");
  const service = "OpenAI Codex CLI";
  const name = `${service} · This computer`;
  const entry: ExplorerFeedEntry = {
    ...FEED[0]!,
    accountLabel: "This computer",
    connectionDisplayName: name,
    connectionId: "codex",
    connectorId: "openai-codex-cli",
    preview: { kind: "generic", title: "The library book drop closes at 6 p.m." },
    sourceName: service,
  };
  const html = await render([], {
    connections: [{ connectionId: "codex", connectorId: entry.connectorId, displayName: name, streams: ["messages"] }],
    feed: [entry],
    selectedConnectionIds: [],
  });
  const { window } = new JSDOM(html);
  try {
    const row = window.document.querySelector('a[href="/data-sources/codex/messages/msg_a"] .rr-g-record-second');
    assert.ok(row?.textContent?.includes(name), row?.textContent ?? "Record source is missing");
  } finally {
    window.close();
  }
});

test("source facets start closed even for included sources, with a separate account and named exclusion", async () => {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  const id = "amazon-account";
  const label = "Amazon · family@example.test";
  const renderFacets = (excluded: string[]) => renderToStaticMarkup(createElement(ConnectionFacets, {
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
    excluded,
    sourceTotal: { connectionId: id, total: 3 },
    onToggle: () => undefined,
    onToggleExclude: () => undefined,
    onToggleStream: () => undefined,
    onToggleExcludeStream: () => undefined,
  }));
  const html = renderFacets([]);
  assert.match(html, /rr-x-facet__account">family@example\.test</u);
  assert.match(html, /title="Amazon · family@example\.test"/u);
  assert.match(html, /title="Exclude Amazon · family@example\.test"[^>]*>Exclude<\/button>/u);
  assert.match(renderFacets([id]), /aria-label="Excluded Amazon · family@example\.test" aria-pressed="true"[^>]*>Excluded<\/button>/u);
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
test("the exact count for a dated source appears both in the heading and beside the source", async () => {
  const html = await render(["messages"], {
    query: "",
    selectedConnectionIds: ["cin_demo_chatgpt_work"],
    since: "2026-07-01",
    until: "2026-07-02",
    activitySummary: { source: "exact_window", text: "Records by day", total: 73 },
  });
  assert.match(html, /class="rr-x-facet__n">73</u);
  assert.match(html, /73 records/u);
});

test("typing a local link filter hides the whole-kind total in both places", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/explore", pretendToBeVisual: true });
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  const globals = { window: dom.window, document: dom.window.document, self: dom.window, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { fireEvent } = await import("@testing-library/react");
  const { ExploreCanvas } = await import("./explore-canvas.tsx");
  const { buildExploreDemoData } = await import("./explore-demo-data.ts");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const base = buildExploreDemoData("results");
    const data = {
      ...base, query: "", feed: FEED, upcoming: [], upcomingTotal: 0, activitySummary: null,
      selectedConnectionIds: ["cin_demo_chatgpt_work"], selectedStreams: ["messages"],
    };
    const kindTotal = Object.assign(Promise.resolve(1500), { status: "fulfilled" as const, value: 1500 });
    await React.act(async () => root.render(createElement(ExploreCanvas, {
      data, kindTotal, explorePath: "/explore", order: "newest", peekRelationships: null, recordsBasePath: "/records",
    })));
    assert.equal(container.querySelector(".rr-x-source-entry .rr-x-facet__n")?.textContent, "1,500");
    const search = container.querySelector('input[aria-label="Search or filter"]');
    assert.ok(search);
    await React.act(async () => { fireEvent.change(search, { target: { value: "has:link" } }); });
    assert.doesNotMatch(container.textContent ?? "", /1,500/u);
  } finally {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test("the role filter still matches a self actor's original value while the row says You", async () => {
  const { buildRecordPreview } = await import("@pdpp/display");
  const preview = buildRecordPreview("message", { actor: "account-owner", title: "Workshop hours" }, null,
    { actor: "actor", title: "primary-title" }, [], "en-US",
    { actor: { x_pdpp_actor_values: { self: ["account-owner"] } } });
  assert.ok(preview);
  const feed = [{
    ...FEED[0]!,
    kind: "generic" as const,
    preview,
  }];
  const html = await render(["messages"], { feed, query: "role:account-owner" });
  assert.match(html, /Workshop hours/u);
  assert.match(html, />You/u);
});

test("Best match keeps the ranking that Newest first replaces with local day order", async () => {
  const feed = [
    { ...untitledRecord("strong", "2026-07-01T11:00:00Z"), preview: { kind: "generic" as const, title: "Strong match" } },
    { ...untitledRecord("weak", "2026-07-02T11:00:00Z"), preview: { kind: "generic" as const, title: "Weak match" } },
  ];
  const search = { feed, fromSearch: true, query: "match" };
  const best = await render(["messages"], { ...search, searchSort: "relevance" });
  assert.ok(best.includes("Strong match") && best.includes("Weak match"));
  assert.ok(best.indexOf("Strong match") < best.indexOf("Weak match"));
  assert.doesNotMatch(best, /rr-x-day__label/);
  const recent = await render(["messages"], { ...search, searchSort: "recent" });
  assert.ok(recent.includes("Strong match") && recent.includes("Weak match"));
  assert.ok(recent.indexOf("Weak match") < recent.indexOf("Strong match"));
  assert.match(recent, /rr-x-day__label/);
});

test("an empty search says that not everything was searched when it can't prove that nothing matched", async () => {
  const message = "Nothing found, but not everything here could be searched.";
  const search = { feed: [], fromSearch: true, query: "coffee" } as unknown as Partial<DemoData>;
  const proven = await render([], { ...search, warnings: [] });
  assert.match(proven, /Nothing matched “coffee”/);
  const unproven = await render([], { ...search, warnings: [{ code: "search_empty_unproven", message }] });
  assert.doesNotMatch(unproven, /Nothing matched/);
  assert.equal(unproven.split(message).length - 1, 1, "said once");
});
