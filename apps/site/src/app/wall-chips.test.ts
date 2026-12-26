// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The number in the opening paragraph ("N data sources work today") is the count of offered chips the wall draws, and the two numbers in the key above the wall are the count of all of them, in the build
// and after a newer catalog arrives in the browser. A service the catalog lists that the wall has no place for is drawn in the "New" card by the build, as
// the browser draws it, so it is counted and shown, never counted alone. These hold for any catalog, so they run on made-up ones that hold such a service.
// The browser half drives the real LiveCatalog component (in a jsdom page, with the build's own chips, key and paragraph around it), not a copy of what it does.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_WALL, wallAreas } from "./built-catalog.tsx";
import { type Catalog, collapseConnectors, NEW_CARD_LINE, wallState } from "./catalog.ts";
import { Legend, OpeningParagraph } from "./count-lines.tsx";
import { FreshChips, FreshSources } from "./fresh-chips.tsx";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";
import { LiveCatalog } from "./live-catalog.tsx";

type Row = readonly [key: string, name: string, tier: "supported" | "preview" | "development"];
const catalogOf = (generatedAt: string, connectors: readonly Row[]): Catalog => ({
  connectors: connectors.map(([key, name, tier]) => ({ key, name, setup: "account" as const, tier })),
  generated_at: generatedAt,
  source_commit: "made-up",
});

const BASE: readonly Row[] = [
  ["gmail", "Gmail", "supported"],
  ["whatsapp", "WhatsApp", "supported"],
  ["oura", "Oura", "development"],
  ["spotify", "Spotify", "development"],
];
const AREAS = LIFE_AREAS.map((area) => ({ sources: area.sources.map(({ id, name }) => ({ id, name })) }));
const words = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** The chips the build draws for a catalog, by key, those it draws as offered, and the numbers the build prints: the paragraph's, and the sum of the key's two. */
function builtPage(catalog: Catalog): { keys: string[]; hero: number; key: number; offered: number; wall: string[]; fresh: string[] } {
  const state = wallState(catalog, LIFE_AREAS, SAME_SERVICE);
  const wall = wallAreas(LIFE_AREAS, state.tiers).flatMap((area) => area.sources.map((source) => source.id));
  const fresh = [...renderToStaticMarkup(createElement("ul", null, createElement(FreshChips, { extras: state.extras }))).matchAll(/data-key="([^"]*)"/g)].map((match) => match[1] ?? "");
  const hero = Number(/(\d+) data sources work today/.exec(words(renderToStaticMarkup(createElement(OpeningParagraph, { counts: state.counts }))))?.[1]);
  const key = [...words(renderToStaticMarkup(createElement(Legend, { counts: state.counts }))).matchAll(/\d+/g)].reduce((sum, match) => sum + Number(match[0]), 0);
  const offered = [...wall.map((id) => state.tiers[id]), ...state.extras.map((extra) => extra.tier)].filter((tier) => tier === "offered").length;
  return { fresh, hero, key, keys: [...wall, ...fresh], offered, wall };
}

test("built with a service the wall does not know, the number in the paragraph is the offered chips and the sum of the key is all of them", () => {
  for (const extra of [[], [["zz_new_thing", "Brand New Thing", "development"]], [["zz_new_thing", "Brand New Thing", "supported"], ["zz_other", "Other Thing", "preview"]]] as const) {
    const drawn = builtPage(catalogOf("2026-12-01T00:00:00Z", [...BASE, ...extra]));
    assert.equal(drawn.keys.length, BASE.length + extra.length);
    assert.equal(drawn.hero, drawn.offered, "the number in the paragraph");
    assert.equal(drawn.key, drawn.keys.length, "the key's two numbers");
    assert.equal(new Set(drawn.keys).size, drawn.keys.length, "one chip for each key");
  }
});

test("the catalog the page is built with: the number, the key and the chips agree, today and for any extras it holds", () => {
  const counts = BUILT_WALL.counts;
  const chips = wallAreas(LIFE_AREAS, BUILT_WALL.tiers).flatMap((area) => area.sources).length + BUILT_WALL.extras.length;
  assert.equal(counts.offered + counts.development, chips);
});

test("the build draws a service the wall has no place for in the New card, which shows exactly when there is one, and draws nothing there otherwise", () => {
  const page = readFileSync(join(import.meta.dirname, "(site)", "page.tsx"), "utf8");
  assert.match(page, /<li className="site-area" data-area="more" hidden=\{BUILT_WALL\.extras\.length === 0\}>/);
  assert.match(page, /<FreshSources extras=\{BUILT_WALL\.extras\} \/>/);
  const markup = renderToStaticMarkup(createElement(FreshChips, { extras: [{ key: "zz_new_thing", name: "Brand New Thing", tier: "development" }] }));
  assert.match(markup, /^<li class="site-chip" data-key="zz_new_thing" data-tier="development"><span aria-hidden="true" class="site-chip__letter">B<\/span><span class="site-chip__name">Brand New Thing<\/span><span class="sr-only site-chip__status">, in development<\/span><\/li>$/);
  assert.equal(renderToStaticMarkup(createElement(FreshChips, { extras: [] })), "");
  // The list is the empty one the page has always had when there is nothing to draw, and holds the chips when there is.
  assert.equal(renderToStaticMarkup(createElement(FreshSources, { extras: [] })), '<ul class="site-area__sources"></ul>');
  assert.match(renderToStaticMarkup(createElement(FreshSources, { extras: [{ key: "zz_new_thing", name: "Brand New Thing", tier: "development" }] })), /^<ul class="site-area__sources"><li class="site-chip" data-key="zz_new_thing"/);
});

test("the New card's one line is written once, and says nothing about when the page was built", () => {
  assert.equal(NEW_CARD_LINE, "Newly added to the catalog.");
  const page = readFileSync(join(import.meta.dirname, "(site)", "page.tsx"), "utf8");
  assert.match(page, /<p className="site-area__line">\{NEW_CARD_LINE\}<\/p>/);
  for (const file of ["(site)/page.tsx", "live-catalog.tsx", "fresh-chips.tsx", "catalog.ts"]) assert.doesNotMatch(readFileSync(join(import.meta.dirname, file), "utf8"), /since this page was built/);
});

// ------------------------------------------------------------------------------------------ the same key listed twice

test("a key listed twice under names the wall classifies differently is one service: one chip, on the wall, none under New, and the numbers agree", () => {
  // Gmail is on the wall; "zz_mail" is a connector listed once as "Gmail (Browser)" (the wall knows it) and once as "Mail Thing" (it does not).
  const twice = catalogOf("2026-12-01T00:00:00Z", [...BASE, ["zz_mail", "Mail Thing", "development"], ["zz_mail", "Gmail (Browser)", "preview"]]);
  const collapsed = collapseConnectors(twice, LIFE_AREAS, SAME_SERVICE).filter((entry) => entry.key === "zz_mail");
  assert.deepEqual(collapsed, [{ key: "zz_mail", name: "Gmail (Browser)", setup: "account", tier: "preview" }]);
  const state = wallState(twice, LIFE_AREAS, SAME_SERVICE);
  assert.deepEqual(state.extras, []);
  const drawn = builtPage(twice);
  assert.deepEqual(drawn.fresh, [], "none under New");
  assert.equal(drawn.keys.length, BASE.length, "one chip for the key, on the wall with Gmail");
  assert.equal(drawn.hero, drawn.offered);
  assert.equal(drawn.key, drawn.keys.length);
  // The order of the two entries does not matter, nor does the tier: the best tier, the wall's name.
  const reversed = catalogOf("2026-12-01T00:00:00Z", [...BASE, ["zz_mail", "Gmail (Browser)", "development"], ["zz_mail", "Mail Thing", "supported"]]);
  assert.deepEqual(collapseConnectors(reversed, LIFE_AREAS, SAME_SERVICE).filter((entry) => entry.key === "zz_mail"), [{ key: "zz_mail", name: "Gmail (Browser)", setup: "account", tier: "supported" }]);
  assert.deepEqual(wallState(reversed, LIFE_AREAS, SAME_SERVICE).extras, []);
  // Neither name known: the first name, once, as an extra.
  assert.deepEqual(wallState(catalogOf("2026-12-01T00:00:00Z", [["zz_x", "First Name", "development"], ["zz_x", "Second Name", "supported"]]), LIFE_AREAS, SAME_SERVICE).extras, [{ key: "zz_x", name: "First Name", tier: "offered" }]);
});

// ------------------------------------------------------------------------------------------ the browser, driving the real component

/** A jsdom page, with the globals the component and React's DOM renderer read. Made once; each test mounts its own tree. */
async function browser() {
  // jsdom ships no types: the little of it used here is described by what is read from it below.
  const moduleName: string = "jsdom";
  const { JSDOM } = (await import(moduleName)) as { JSDOM: new (html: string, options: object) => { window: Window & typeof globalThis } };
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
  const { window } = dom;
  const globals: Record<string, unknown> = {
    cancelAnimationFrame: () => undefined,
    document: window.document,
    getComputedStyle: window.getComputedStyle.bind(window),
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    innerHeight: 768,
    matchMedia: () => ({ matches: false }),
    Node: window.Node,
    window,
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator, writable: true });
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  return { act, createRoot, window };
}

/**
 * The built page's wall around the real LiveCatalog: the paragraph, the key, the wall's chips as the build draws them, the "New" card with its chips, and
 * the component, which then fetches `newer`. Returns what is on the page afterwards.
 */
async function liveAfter(built: Catalog, newer: Catalog) {
  const { act, createRoot, window } = await browser();
  const state = wallState(built, LIFE_AREAS, SAME_SERVICE);
  const calls: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (url: string) => {
      calls.push(url);
      return { json: async () => ({ ...newer }), ok: true };
    },
    writable: true,
  });
  const tree: ReactElement = createElement(
    "div",
    null,
    createElement("p", null, createElement(OpeningParagraph, { counts: state.counts })),
    createElement(
      "section",
      null,
      createElement(Legend, { counts: state.counts }),
      createElement(
        "ul",
        { className: "site-areas" },
        ...wallAreas(LIFE_AREAS, state.tiers).map((area) =>
          createElement("li", { className: "site-area", key: area.key }, createElement("ul", { className: "site-area__sources" }, ...area.sources.map((source) => createElement("li", { className: "site-chip", "data-key": source.id, "data-tier": state.tiers[source.id], key: source.id }, source.name)))),
        ),
        createElement("li", { className: "site-area", "data-area": "more", hidden: state.extras.length === 0, key: "more" }, createElement("h3", null, "New"), createElement("p", { className: "site-area__line" }, NEW_CARD_LINE), createElement(FreshSources, { extras: state.extras })),
        createElement("li", { className: "site-area site-area--more", key: "next" }),
      ),
      createElement(LiveCatalog, { areas: AREAS, builtAt: built.generated_at, follow: true, sameService: SAME_SERVICE }),
    ),
  );
  const container = window.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  await act(async () => {
    root.render(tree);
  });
  for (let round = 0; round < 3; round += 1) await act(async () => new Promise<void>((done) => setTimeout(done, 5)));
  const text = (selector: string): number[] => [...container.querySelectorAll(selector)].map((element) => Number(element.textContent));
  const result = {
    asked: calls,
    freshKeys: [...container.querySelectorAll('[data-area="more"] .site-chip[data-key]')].map((chip) => chip.getAttribute("data-key")),
    freshHidden: container.querySelector('[data-area="more"]')?.hasAttribute("hidden") ?? null,
    hero: text('p:not(.site-legend) [data-count="offered"]')[0],
    keys: [...container.querySelectorAll(".site-chip[data-key]")].map((chip) => chip.getAttribute("data-key") ?? ""),
    legend: { development: text('section [data-count="development"]')[0], offered: text('section [data-count="offered"]')[0] },
    wallKeys: [...container.querySelectorAll(".site-area:not([data-area]) .site-chip[data-key]")].map((chip) => chip.getAttribute("data-key") ?? ""),
  };
  await act(async () => root.unmount());
  window.close();
  return result;
}

test("the real LiveCatalog, given a newer catalog: one chip for each service counted, so the paragraph's number equals the offered chips and the key's two numbers all of them, whatever it adds, drops or lists twice", async () => {
  const built = catalogOf("2026-12-01T00:00:00Z", [...BASE, ["zz_new_thing", "Brand New Thing", "development"]]);
  const newers: [string, Catalog][] = [
    ["drops a wall service and the built extra, adds a wall service and extras, one listed twice", catalogOf("2026-12-14T00:00:00Z", [["gmail", "Gmail", "supported"], ["oura", "Oura", "supported"], ["steam", "Steam", "supported"], ["zz_a", "Thing A", "development"], ["zz_b", "Thing B", "supported"], ["zz_b", "Thing B", "development"]])],
    ["keeps everything and moves the extra to offered", catalogOf("2026-12-14T00:00:00Z", [...BASE, ["zz_new_thing", "Brand New Thing", "supported"]])],
    ["lists only the wall's services", catalogOf("2026-12-14T00:00:00Z", BASE)],
    ["lists one key twice under a name the wall knows and one it does not", catalogOf("2026-12-14T00:00:00Z", [...BASE, ["zz_mail", "Mail Thing", "development"], ["zz_mail", "Gmail (Browser)", "preview"]])],
  ];
  for (const [what, newer] of newers) {
    const after = await liveAfter(built, newer);
    const expected = wallState(newer, LIFE_AREAS, SAME_SERVICE);
    assert.deepEqual(after.asked, ["/catalog.json"], what);
    assert.equal(after.keys.length, expected.counts.offered + expected.counts.development, `${what}: the chips are the services counted`);
    assert.equal(after.hero, expected.counts.offered, `${what}: the paragraph's number`);
    assert.equal((after.legend.offered ?? 0) + (after.legend.development ?? 0), after.keys.length, `${what}: the key's two numbers`);
    assert.deepEqual(after.legend, { development: expected.counts.development, offered: expected.counts.offered }, `${what}: each tier`);
    assert.equal(new Set(after.keys).size, after.keys.length, `${what}: one chip for each key`);
    assert.equal(after.freshHidden, after.freshKeys.length === 0, `${what}: the New card shows when it holds a chip`);
  }
  // The key listed twice is the wall's own Gmail chip (not a second chip, not under New).
  const twice = await liveAfter(built, newers[3]?.[1] ?? built);
  assert.deepEqual(twice.freshKeys, []);
  assert.equal(twice.keys.length, BASE.length);
  assert.equal(twice.keys.includes("zz_mail"), false);
});

test("the real LiveCatalog leaves the page as built for a bad newer catalog: future-dated, empty, one that lists nothing the wall draws, one with a key that is two services", async () => {
  const built = catalogOf("2026-12-01T00:00:00Z", [...BASE, ["zz_new_thing", "Brand New Thing", "development"]]);
  const before = await liveAfter(built, built);
  for (const bad of [
    catalogOf("2999-01-01T00:00:00Z", BASE),
    catalogOf("2026-12-14T00:00:00Z", []),
    catalogOf("2026-12-14T00:00:00Z", [["zz_only", "Only Thing", "supported"]]),
    catalogOf("2026-11-01T00:00:00Z", BASE),
    // One key under two names the wall knows as different services (Gmail, WhatsApp), in either order: refused whole, whatever else it adds.
    catalogOf("2026-12-14T00:00:00Z", [...BASE, ["zz_both", "Gmail (Browser)", "supported"], ["zz_both", "WhatsApp (Web)", "supported"], ["zz_added", "Added Thing", "supported"]]),
    catalogOf("2026-12-14T00:00:00Z", [...BASE, ["zz_both", "WhatsApp (Web)", "supported"], ["zz_both", "Gmail (Browser)", "supported"], ["zz_added", "Added Thing", "supported"]]),
  ]) {
    const after = await liveAfter(built, bad);
    assert.deepEqual(after.keys.sort(), builtPage(built).keys.sort());
    assert.equal(after.hero, builtPage(built).hero);
  }
  assert.equal(before.keys.length, builtPage(built).keys.length);
});

test("page.tsx hands LiveCatalog the props the tests above mount it with, and places it inside the sources section after the wall", () => {
  const page = readFileSync(join(import.meta.dirname, "(site)", "page.tsx"), "utf8");
  const tag = /<LiveCatalog\s[\s\S]*?\n\s*\/>/.exec(page)?.[0].replace(/\s+/g, " ");
  // The props the tests use: every area's sources as id and name (AREAS), the date the page was built with, follow on, and the wall's own sameService.
  assert.equal(
    tag,
    "<LiveCatalog areas={LIFE_AREAS.map((area) => ({ sources: area.sources.map(({ id, name }) => ({ id, name })) }))} builtAt={BUILT_CATALOG.generated_at} follow={!PINNED_BUILD} sameService={SAME_SERVICE} />",
  );
  assert.equal(page.match(/<LiveCatalog\b/g)?.length, 1);
  // Inside the section the legend, chips and New card are in: after its list of areas and before the section closes.
  const start = page.indexOf('<section aria-labelledby="sources-title"');
  const end = page.indexOf("</section>", start);
  assert.ok(start > 0 && end > start);
  const section = page.slice(start, end);
  assert.ok(section.includes("<LiveCatalog"), "inside the sources section");
  assert.ok(section.indexOf("<LiveCatalog") > section.lastIndexOf('<li className="site-area site-area--more"'), "after the wall's list");
  assert.ok(section.indexOf('data-area="more"') > 0 && section.indexOf("<Legend") > 0, "the New card and the key are in the same section");
  // And that section holds one list of areas and one New card, the ones the component reads.
  assert.equal(section.match(/className="site-areas"/g)?.length, 1);
  assert.equal(section.match(/data-area="more"/g)?.length, 1);
});
