// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { type Catalog, countsAt, fillStep, isNewer, readCatalog, serviceName, trimCatalog, wallState } from "./catalog.ts";
import { isConnectorTierShownInAdd } from "../../../console/src/app/(console)/lib/source-setup-development.ts";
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

test("today's catalog: 12 services a person can add, 47 in development, nothing unplaced", () => {
  const state = wallState(BUILT, LIFE_AREAS, SAME_SERVICE);
  assert.deepEqual(state.extras, []);
  assert.deepEqual(state.counts, { development: 47, offered: 12 });
  // A service takes its best connector, and preview is not offered: Oura's browser connector is a preview.
  assert.equal(state.tiers.oura, "development");
  // A wall service the catalog lacks is in development.
  assert.equal(state.tiers.signal, "development");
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
});

test("the fill takes the same time however many chips there are, and counts only chips that are in", () => {
  assert.equal(fillStep(59, 1100) * 58, 1100);
  assert.equal(fillStep(80, 1100) * 79, 1100);
  assert.equal(fillStep(1, 1100), 0);
  assert.deepEqual(countsAt(["offered", "development", "offered"], 0), { development: 0, offered: 0 });
  assert.deepEqual(countsAt(["offered", "development", "offered"], 2), { development: 1, offered: 1 });
  assert.deepEqual(countsAt(["offered", "development", "offered"], 9), { development: 1, offered: 2 });
});
