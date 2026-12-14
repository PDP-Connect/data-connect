// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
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

// 1,500 against 32: the heading printed the stream's own total, the sidebar printed the rows loaded so far (one page).
const arrived = (value: number | null) => Object.assign(Promise.resolve(value), { status: "fulfilled" as const, value });

test("the heading and the sidebar beside the chosen kind print the same number from the same read", async () => {
  const { ExploreScopeLine, KindFacetCount } = await import("./explore-canvas.tsx");
  const total = arrived(1500);
  const heading = renderToStaticMarkup(<ExploreScopeLine countLine={null} kindTotal={total} onClear={() => {}} scopeWords="Owned games · Steam" />);
  const side = renderToStaticMarkup(<KindFacetCount loaded={32} total={total} />);
  assert.match(heading, /1,500 records/);
  assert.match(side, />1,500</);
  assert.doesNotMatch(side, /32/);
});

test("when the total could not be read, the sidebar says its number is only what has loaded", async () => {
  const { KindFacetCount } = await import("./explore-canvas.tsx");
  assert.match(renderToStaticMarkup(<KindFacetCount loaded={32} total={arrived(null)} />), />32 so far</);
});

test("while the total is on its way the sidebar shows no number that could contradict it", async () => {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  const never = new Promise<number | null>(() => {});
  const connection = { connectionId: "c1", connectorId: "steam", displayName: "Steam", streams: ["owned_games"] };
  const groups = [{ connectionId: "c1", connectorId: "steam", displayName: "Steam", loadedTotal: 32, streams: [{ excluded: false, loadedCount: 32, selected: true, stream: "owned_games" }] }];
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(<ConnectionFacets connections={[connection]} connectorIcons={{}} excluded={[]} groups={groups} kindTotal={never} sourceTotal={{ connectionId: "c1", total: never }} onToggle={() => {}} onToggleExclude={() => {}} onToggleExcludeStream={() => {}} onToggleStream={() => {}} selected={["c1"]} />);
    });
    const expand = container.querySelector('button[aria-label="Show types of data for Steam"]');
    assert.ok(expand);
    assert.equal(container.querySelector(".rr-x-source-entry .rr-x-facet__n"), null);
    await React.act(async () => {
      expand.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    const kindGroup = container.querySelector(".rr-x-source-group");
    assert.ok(kindGroup);
    assert.match(kindGroup.textContent ?? "", /Owned games/);
    assert.ok(kindGroup.querySelector('[aria-label="Counting records"]'));
    assert.doesNotMatch(kindGroup.textContent ?? "", /\b32\b/u);
    await React.act(async () => {
      root.render(<ConnectionFacets connections={[connection]} connectorIcons={{}} excluded={[]} groups={groups} kindTotal={arrived(1500)} sourceTotal={{ connectionId: "c1", total: arrived(1500) }} onToggle={() => {}} onToggleExclude={() => {}} onToggleExcludeStream={() => {}} onToggleStream={() => {}} selected={["c1"]} />);
    });
    assert.equal(container.querySelector(".rr-x-source-entry .rr-x-facet__n")?.textContent, "1,500");
  } finally {
    await React.act(async () => { root.unmount(); });
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
