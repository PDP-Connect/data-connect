// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The number in the opening paragraph ("from N services") and the two numbers in the key above the wall are the count of chips the wall draws, in the build
// and after a newer catalog arrives in the browser. A service the catalog lists that the wall has no place for is drawn in the "New" card by the build, as
// the browser draws it, so it is counted and shown, never counted alone. These hold for any catalog, so they run on made-up ones that hold such a service.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_WALL, wallAreas } from "./built-catalog.tsx";
import { type Catalog, countOf, newerWall, planChips, wallState } from "./catalog.ts";
import { Legend, OpeningParagraph } from "./count-lines.tsx";
import { FreshChips, FreshSources } from "./fresh-chips.tsx";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";

const catalogOf = (generatedAt: string, connectors: readonly (readonly [key: string, name: string, tier: "supported" | "preview" | "development"])[]): Catalog => ({
  connectors: connectors.map(([key, name, tier]) => ({ key, name, tier })),
  generated_at: generatedAt,
  source_commit: "made-up",
});

const NAMES = new Map(LIFE_AREAS.flatMap((area) => area.sources.map((source) => [source.id, source.name] as const)));
const NOW = Date.parse("2026-12-15T12:00:00.000Z");

/** The chips the build draws for a catalog, by key: one for each service on the wall, then the "New" card's. */
function builtChips(catalog: Catalog): { keys: string[]; hero: number; key: number } {
  const state = wallState(catalog, LIFE_AREAS, SAME_SERVICE);
  const wall = wallAreas(LIFE_AREAS, state.tiers).flatMap((area) => area.sources.map((source) => source.id));
  const fresh = [...renderToStaticMarkup(createElement("ul", null, createElement(FreshChips, { extras: state.extras }))).matchAll(/data-key="([^"]*)"/g)].map((match) => match[1] ?? "");
  const words = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const hero = Number(/from (\d+) services/.exec(words(renderToStaticMarkup(createElement(OpeningParagraph, { counts: state.counts }))))?.[1]);
  const key = [...words(renderToStaticMarkup(createElement(Legend, { counts: state.counts }))).matchAll(/\d+/g)].reduce((sum, match) => sum + Number(match[0]), 0);
  return { hero, key, keys: [...wall, ...fresh] };
}

const BASE: readonly (readonly [string, string, "supported" | "preview" | "development"])[] = [
  ["gmail", "Gmail", "supported"],
  ["whatsapp", "WhatsApp", "supported"],
  ["oura", "Oura", "development"],
  ["spotify", "Spotify", "development"],
];

test("built with a service the wall does not know, the number in the paragraph, the sum of the key and the count of chips are equal", () => {
  for (const extra of [[], [["zz_new_thing", "Brand New Thing", "development"]], [["zz_new_thing", "Brand New Thing", "supported"], ["zz_other", "Other Thing", "preview"]]] as const) {
    const catalog = catalogOf("2026-12-01T00:00:00Z", [...BASE, ...extra]);
    const drawn = builtChips(catalog);
    assert.equal(drawn.keys.length, BASE.length + extra.length);
    assert.equal(drawn.hero, drawn.keys.length, "the number in the paragraph");
    assert.equal(drawn.key, drawn.keys.length, "the key's two numbers");
    assert.equal(new Set(drawn.keys).size, drawn.keys.length, "one chip for each key");
  }
});

test("the catalog the page is built with: the number, the key and the chips agree, today and for any extras it holds", () => {
  const counts = BUILT_WALL.counts;
  const chips = wallAreas(LIFE_AREAS, BUILT_WALL.tiers).flatMap((area) => area.sources).length + BUILT_WALL.extras.length;
  assert.equal(countOf(counts, "total"), chips);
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

/** The chips on the wall after a newer catalog arrives in the browser, by the same plan live-catalog.tsx applies: those kept, then those added. */
function afterNewer(built: Catalog, newer: Catalog): { keys: string[]; counts: { offered: number; development: number }; total: number } | null {
  const areas = LIFE_AREAS.map((area) => ({ sources: area.sources.map(({ id, name }) => ({ id, name })) }));
  const state = newerWall(newer, built, areas, SAME_SERVICE, NOW);
  if (!state) return null;
  const plan = planChips(state, NAMES, builtChips(built).keys);
  const keys = [...builtChips(built).keys.filter((key) => !plan.remove.includes(key)), ...plan.arrivals.map((arrival) => arrival.key)];
  const tierOf = (key: string): string | undefined => plan.keep[key] ?? plan.arrivals.find((arrival) => arrival.key === key)?.tier;
  return { counts: { development: keys.filter((key) => tierOf(key) === "development").length, offered: keys.filter((key) => tierOf(key) === "offered").length }, keys, total: countOf(state.counts, "total") };
}

test("after a newer catalog arrives, the count of chips is the number the page shows, whatever the catalog adds, drops or lists twice", () => {
  const built = catalogOf("2026-12-01T00:00:00Z", [...BASE, ["zz_new_thing", "Brand New Thing", "development"]]);
  const newers: Catalog[] = [
    // Drops a wall service and the built extra; adds another wall service and two extras, one of them listed twice.
    catalogOf("2026-12-14T00:00:00Z", [["gmail", "Gmail", "supported"], ["oura", "Oura", "supported"], ["steam", "Steam", "supported"], ["zz_a", "Thing A", "development"], ["zz_b", "Thing B", "supported"], ["zz_b", "Thing B", "development"]]),
    // Keeps everything and moves the extra to offered.
    catalogOf("2026-12-14T00:00:00Z", [...BASE, ["zz_new_thing", "Brand New Thing", "supported"]]),
    // Lists only the wall's services.
    catalogOf("2026-12-14T00:00:00Z", BASE),
  ];
  for (const newer of newers) {
    const after = afterNewer(built, newer);
    assert.ok(after, "taken");
    assert.equal(after.keys.length, after.total, "the count of chips is the number the paragraph shows");
    assert.equal(after.counts.offered + after.counts.development, after.keys.length, "the key's two numbers add up to the chips");
    assert.equal(new Set(after.keys).size, after.keys.length, "one chip for each key");
    assert.deepEqual(after.counts, wallState(newer, LIFE_AREAS, SAME_SERVICE).counts, "and each tier's chips are the key's number");
  }
  // A bad newer catalog changes nothing: the build's chips stand.
  assert.equal(afterNewer(built, catalogOf("2030-01-01T00:00:00Z", BASE)), null);
});
