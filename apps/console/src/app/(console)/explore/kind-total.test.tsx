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

test("typing a type of data shows the matching types under each source, open, and clearing brings back the browsing view", async () => {
  const { ConnectionFacets } = await import("./explore-canvas.tsx");
  // Invented sources: two accounts of one service and one other source, three types each, so the filter is offered.
  const source = (connectionId: string, displayName: string, labels: Record<string, string>) => ({
    connection: { connectionId, connectorId: connectionId.startsWith("steam") ? "steam" : "journal", displayName, streams: Object.keys(labels), streamLabels: labels },
    group: { connectionId, connectorId: "x", displayName, loadedTotal: 3, streams: Object.keys(labels).map((stream) => ({ excluded: false, loadedCount: 1, selected: false, stream })) },
  });
  const all = [
    source("steam-a", "Steam · fixture-one", { owned_games: "Owned games", achievements: "Achievements", friends: "Friends" }),
    source("steam-b", "Steam · fixture-two", { owned_games: "Owned games", wishlist: "Wishlist", reviews: "Reviews" }),
    source("journal", "Garden Journal", { plantings: "Plantings", harvests: "Harvests", weather_notes: "Weather notes" }),
  ];
  const calls: string[] = [];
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
  const entries = () => [...container.querySelectorAll(".rr-x-source-entry")];
  const open = () => entries().flatMap((entry) => {
    const group = entry.querySelector(".rr-x-source-group");
    return group ? [group.textContent ?? ""] : [];
  });
  const disclosure = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label$="types of data for ${name}"]`);
  const press = (button: HTMLButtonElement | null) => React.act(async () => {
    assert.ok(button);
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  const type = (value: string) => React.act(async () => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter data sources and types of data"]');
    assert.ok(input, "the filter is offered for nine types");
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const status = () => container.querySelector('[role="status"]')?.textContent ?? "";
  try {
    await React.act(async () => {
      root.render(<ConnectionFacets connections={all.map((s) => s.connection)} connectorIcons={{}} excluded={[]} groups={all.map((s) => s.group)}
        onToggle={(id) => calls.push(`source ${id}`)} onToggleExclude={(id) => calls.push(`exclude ${id}`)} onToggleExcludeStream={(stream) => calls.push(`exclude ${stream}`)} onToggleStream={(stream) => calls.push(`kind ${stream}`)} selected={[]} />);
    });
    // Browsing: closed until opened by hand.
    assert.deepEqual(open(), []);
    await press(disclosure("Garden Journal"));
    assert.equal(open().length, 1);
    assert.match(open()[0]!, /Plantings/);

    // A type found under two accounts whose names do not match: both open at once, showing only that type.
    await type("owned");
    assert.equal(entries().length, 2);
    assert.equal(open().length, 2);
    for (const group of open()) {
      assert.match(group, /1 of 3 types of data/);
      assert.match(group, /Owned games/);
      assert.doesNotMatch(group, /Achievements|Friends|Wishlist|Reviews/);
    }
    assert.equal(disclosure("Steam · fixture-one")?.getAttribute("aria-expanded"), "true");
    assert.equal(disclosure("Steam · fixture-one")?.getAttribute("aria-label"), "Hide types of data for Steam · fixture-one");
    // Closing one while searching closes just that one, and its control says so.
    await press(disclosure("Steam · fixture-one"));
    assert.equal(open().length, 1);
    assert.equal(disclosure("Steam · fixture-one")?.getAttribute("aria-expanded"), "false");
    assert.equal(disclosure("Steam · fixture-one")?.getAttribute("aria-label"), "Show types of data for Steam · fixture-one");
    assert.equal(status(), "");

    // Clearing the search brings back the group opened by hand, and only it.
    await type("");
    assert.equal(entries().length, 3);
    assert.equal(open().length, 1);
    assert.match(open()[0]!, /Plantings/);
    assert.equal(disclosure("Steam · fixture-two")?.getAttribute("aria-expanded"), "false");

    await type("owned");
    assert.equal(open().length, 2, "a new search reveals previously collapsed matches");

    // A source found by its name stays closed and opens to every one of its types.
    await type("garden");
    assert.equal(entries().length, 1);
    assert.deepEqual(open(), []);
    await press(disclosure("Garden Journal"));
    assert.match(open()[0]!, /3 types of data/);
    assert.match(open()[0]!, /Plantings[\s\S]*Harvests[\s\S]*Weather notes/);

    // Nothing matches: the note says so, in the line a screen reader announces.
    await type("zzz-invented");
    assert.equal(entries().length, 0);
    assert.equal(status(), "No matching data sources or types of data. Try a different search.");

    assert.deepEqual(calls, [], "typing and opening groups never choose what the main view shows");
  } finally {
    await React.act(async () => { root.unmount(); });
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
