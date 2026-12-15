// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { byOffered, type Catalog, countsAt, fillStep, isNewer, readCatalog, serviceName, trimCatalog, wallState } from "./catalog.ts";
import { isConnectorTierShownInAdd } from "../../../console/src/app/(console)/lib/source-setup-development.ts";
import { wallAreas } from "./built-catalog.tsx";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";

const BUILT = readCatalog(JSON.parse(readFileSync(new URL("../../public/catalog.json", import.meta.url), "utf8")));

const registry = {
  catalog_version: "1.0",
  connectors: [
    { connector_key: "oura-browser", display_name: "Oura (Browser Sign-In)", extra: { big: true }, tier: "preview" },
    { connector_key: "apple-health", display_name: "Apple Health", tier: "development" },
  ],
  generated_at: "2026-12-08T16:35:47.000Z",
  source_commit: "abc",
};

test("trimCatalog keeps key, name and tier, makes keys underscored and sorts them", () => {
  assert.deepEqual(trimCatalog(registry), {
    connectors: [
      { key: "apple_health", name: "Apple Health", tier: "development" },
      { key: "oura_browser", name: "Oura (Browser Sign-In)", tier: "preview" },
    ],
    generated_at: "2026-12-08T16:35:47.000Z",
    source_commit: "abc",
  });
});

test("trimCatalog and readCatalog refuse a shape they do not know", () => {
  assert.throws(() => trimCatalog(null));
  assert.throws(() => trimCatalog({ ...registry, connectors: "no" }));
  assert.throws(() => trimCatalog({ ...registry, connectors: [{ connector_key: "x", display_name: "X", tier: "beta" }] }));
  assert.throws(() => trimCatalog({ ...registry, generated_at: 5 }));
  assert.throws(() => readCatalog(registry));
  assert.deepEqual(readCatalog(trimCatalog(registry)), trimCatalog(registry));
});

test("serviceName drops the way of collecting", () => {
  assert.equal(serviceName("Oura (Browser Sign-In)"), "Oura");
  assert.equal(serviceName("Fitbit (Export)"), "Fitbit");
  assert.equal(serviceName("Character.AI"), "Character.AI");
});

test("the wall places every catalog service once, and counts exactly the chips it shows", () => {
  const state = wallState(BUILT, LIFE_AREAS, SAME_SERVICE);
  // Each connector alone is one service: a wall service, or an extra the wall does not know.
  const placed = BUILT.connectors.map((connector) => {
    const alone = wallState({ ...BUILT, connectors: [connector] }, LIFE_AREAS, SAME_SERVICE);
    assert.equal(Object.keys(alone.tiers).length + alone.extras.length, 1, connector.key);
    return Object.keys(alone.tiers)[0] ?? `extra:${alone.extras[0]?.key}`;
  });
  assert.equal(Object.keys(state.tiers).length + state.extras.length, new Set(placed).size);
  // Counts are the chips of each kind: the built wall's chips, plus the services the wall does not know.
  const chips = wallAreas(LIFE_AREAS, state.tiers).flatMap((area) => area.sources.map((source) => state.tiers[source.id]));
  assert.equal(chips.length, Object.keys(state.tiers).length);
  const count = (tier: "offered" | "development") => [...chips, ...state.extras.map((extra) => extra.tier)].filter((value) => value === tier).length;
  assert.deepEqual(state.counts, { development: count("development"), offered: count("offered") });
});

test("a wall service the catalog has no connector for is neither shown nor counted, and returns when a catalog lists it", () => {
  const wall = [{ sources: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }] }];
  const only = (...keys: string[]): Catalog => ({ ...BUILT, connectors: keys.map((key) => ({ key, name: key, tier: "supported" as const })) });
  const without = wallState(only("alpha"), wall, {});
  assert.deepEqual(without.tiers, { alpha: "offered" });
  assert.deepEqual(without.counts, { development: 0, offered: 1 });
  const withBoth = wallState(only("alpha", "beta"), wall, {});
  assert.deepEqual(withBoth.tiers, { alpha: "offered", beta: "offered" });
  assert.deepEqual(withBoth.counts, { development: 0, offered: 2 });
  // The grouping stays: an area keeps its unlisted services in LIFE_AREAS and shows only the listed ones, and an area with none is not shown.
  const areas = [{ key: "a", line: "", sources: wall[0]?.sources ?? [], title: "A" }, { key: "b", line: "", sources: [{ id: "gamma", name: "Gamma" }], title: "B" }];
  assert.deepEqual(wallAreas(areas, without.tiers).map((area) => [area.key, area.sources.map((source) => source.id)]), [["a", ["alpha"]]]);
});

test("a live catalog that adds a service, promotes one and adds a second way to collect Fitbit", () => {
  const live: Catalog = {
    ...BUILT,
    connectors: [
      ...BUILT.connectors.map((connector) => (connector.key === "doordash" ? { ...connector, tier: "supported" as const } : connector)),
      { key: "bluesky", name: "Bluesky (Browser Sign-In)", tier: "development" },
      { key: "fitbit_export", name: "Fitbit (Export)", tier: "development" },
    ],
    generated_at: "2026-12-09T00:00:00.000Z",
  };
  const before = wallState(BUILT, LIFE_AREAS, SAME_SERVICE);
  const after = wallState(live, LIFE_AREAS, SAME_SERVICE);
  assert.deepEqual(after.extras, [{ key: "bluesky", name: "Bluesky", tier: "development" }]);
  assert.equal(before.tiers.doordash, "development");
  assert.equal(after.tiers.doordash, "offered");
  assert.equal(after.tiers.fitbit, before.tiers.fitbit);
  assert.deepEqual(after.counts, { development: before.counts.development - 1 + 1, offered: before.counts.offered + 1 });
});

test("a second way to collect a service lends it a better tier by name", () => {
  const catalog: Catalog = { ...BUILT, connectors: [...BUILT.connectors, { key: "fitbit_export", name: "Fitbit (Export)", tier: "supported" }] };
  assert.equal(wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers.fitbit, "offered");
});

test("two connectors for one new service make one extra, at the better tier", () => {
  const catalog: Catalog = {
    ...BUILT,
    connectors: [...BUILT.connectors, { key: "bluesky", name: "Bluesky", tier: "development" }, { key: "bluesky_browser", name: "Bluesky (Browser Sign-In)", tier: "supported" }],
  };
  assert.deepEqual(wallState(catalog, LIFE_AREAS, SAME_SERVICE).extras, [{ key: "bluesky", name: "Bluesky", tier: "offered" }]);
});

test("the wall offers a tier exactly when the app's Add page does", () => {
  for (const tier of ["supported", "preview", "development"] as const) {
    const catalog: Catalog = { ...BUILT, connectors: [{ key: "alpha", name: "Alpha", tier }] };
    const area = [{ sources: [{ id: "alpha", name: "Alpha" }] }];
    assert.equal(wallState(catalog, area, {}).tiers.alpha === "offered", isConnectorTierShownInAdd(tier, false), tier);
  }
});

test("an older live catalog never replaces the built one", () => {
  assert.equal(isNewer({ ...BUILT, generated_at: "2020-01-01T00:00:00Z" }, BUILT), false);
  assert.equal(isNewer(BUILT, BUILT), true);
  assert.equal(isNewer({ ...BUILT, generated_at: "2030-01-01T00:00:00Z" }, BUILT), true);
  // A date that does not parse on either side: the page cannot tell, so it keeps the catalog it was built with.
  for (const bad of ["", "not a date", "2026-13-45", "yesterday"]) {
    assert.equal(isNewer({ ...BUILT, generated_at: bad }, BUILT), false, `live date ${JSON.stringify(bad)}`);
    assert.equal(isNewer({ ...BUILT, generated_at: "2030-01-01T00:00:00Z" }, { generated_at: bad }), false, `built date ${JSON.stringify(bad)}`);
  }
  assert.equal(isNewer({ ...BUILT, generated_at: "nope" }, { generated_at: "nope" }), false);
});

test("the fill takes the same time however many chips there are, and counts only chips that are in", () => {
  assert.equal(fillStep(59, 1100) * 58, 1100);
  assert.equal(fillStep(80, 1100) * 79, 1100);
  assert.equal(fillStep(1, 1100), 0);
  assert.deepEqual(countsAt(["offered", "development", "offered"], 0), { development: 0, offered: 0 });
  assert.deepEqual(countsAt(["offered", "development", "offered"], 2), { development: 1, offered: 1 });
  assert.deepEqual(countsAt(["offered", "development", "offered"], 9), { development: 1, offered: 2 });
});

test("byOffered puts the part with most offered first, keeps the order of ties, and puts a part with none after every part with some", () => {
  const parts = [{ name: "none-1", offered: 0 }, { name: "one-1", offered: 1 }, { name: "two-1", offered: 2 }, { name: "none-2", offered: 0 }, { name: "one-2", offered: 1 }, { name: "two-2", offered: 2 }];
  assert.deepEqual(byOffered(parts, (part) => part.offered).map((part) => part.name), ["two-1", "two-2", "one-1", "one-2", "none-1", "none-2"]);
  // With every count equal nothing moves, and the input is not changed.
  assert.deepEqual(byOffered(parts, () => 1), parts);
  assert.equal(parts[0]?.name, "none-1");
  assert.deepEqual(byOffered([], () => 0), []);
});

test("with the nine services a new person can add today, the wall puts Health and Work last", () => {
  const today = ["amazon", "apple_contacts", "chatgpt", "gmail", "groupme", "jellyfin", "reddit", "steam", "ynab"];
  const catalog: Catalog = {
    ...BUILT,
    connectors: LIFE_AREAS.flatMap((area) => area.sources).map((source) => ({ key: source.id, name: source.name, tier: today.includes(source.id) ? ("supported" as const) : ("development" as const) })),
  };
  const order = wallAreas(LIFE_AREAS, wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers).map((area) => area.title);
  assert.deepEqual(order, ["Conversations", "Money", "Taste", "AI chats", "Social", "Days", "Health", "Work"]);
});
