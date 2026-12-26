// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { AmbiguousKeyError, byOffered, type Catalog, collapseConnectors, countsAt, fillStep, isNewer, newerWall, readCatalog, serviceName, type Setup, setupOf, trimCatalog, wallState } from "./catalog.ts";
import { classifyConnectorSetupModality } from "../../../../reference-implementation/server/connection-setup-plan.ts";
import { isSourceOfferedInAdd } from "../../../console/src/app/(console)/lib/source-setup-development.ts";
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

test("trimCatalog keeps key, name, tier and how it is set up, makes keys underscored and sorts them", () => {
  assert.deepEqual(trimCatalog(registry), {
    connectors: [
      { key: "apple_health", name: "Apple Health", setup: "account" as const, tier: "development" },
      { key: "oura_browser", name: "Oura (Browser Sign-In)", setup: "account" as const, tier: "preview" },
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
  // A copy from before the catalog said how a connector is set up cannot say what the app offers: refused.
  assert.throws(() => readCatalog({ ...trimCatalog(registry), connectors: [{ key: "x", name: "X", tier: "supported" }] }), /setup/);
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
  const only = (...keys: string[]): Catalog => ({ ...BUILT, connectors: keys.map((key) => ({ key, name: key, setup: "account" as const, tier: "supported" as const })) });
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
      { key: "bluesky", name: "Bluesky (Browser Sign-In)", setup: "account" as const, tier: "development" },
      { key: "fitbit_export", name: "Fitbit (Export)", setup: "account" as const, tier: "development" },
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
  const catalog: Catalog = { ...BUILT, connectors: [...BUILT.connectors, { key: "fitbit_export", name: "Fitbit (Export)", setup: "account" as const, tier: "supported" }] };
  assert.equal(wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers.fitbit, "offered");
});

test("two connectors for one new service make one extra, at the better tier", () => {
  const catalog: Catalog = {
    ...BUILT,
    connectors: [...BUILT.connectors, { key: "bluesky", name: "Bluesky", setup: "account" as const, tier: "development" }, { key: "bluesky_browser", name: "Bluesky (Browser Sign-In)", setup: "account" as const, tier: "supported" }],
  };
  assert.deepEqual(wallState(catalog, LIFE_AREAS, SAME_SERVICE).extras, [{ key: "bluesky", name: "Bluesky", tier: "offered" }]);
});

test("the wall counts a service when the app can add it, released or in preview, whichever way it is set up", () => {
  const area = [{ sources: [{ id: "alpha", name: "Alpha" }] }];
  const offered: string[] = [];
  for (const tier of ["supported", "preview", "development"] as const) {
    for (const setup of ["computer", "file", "account"] as const) {
      const state = wallState({ ...BUILT, connectors: [{ key: "alpha", name: "Alpha", setup, tier }] }, area, {});
      if (tier !== "development") assert.ok(isSourceOfferedInAdd({ onThisComputer: setup === "computer", tier }, { deviceSources: true, earlyFeatures: true }), `the app can add ${tier}, ${setup}`);
      if (state.tiers.alpha === "offered") offered.push(`${tier}, ${setup}`);
      assert.deepEqual(state.files, tier !== "development" && setup === "file" ? ["alpha"] : [], `${tier}, ${setup}`);
    }
  }
  assert.deepEqual(offered, ["supported, computer", "supported, file", "supported, account", "preview, computer", "preview, file", "preview, account"]);
});

test("a service with two connectors takes the better one, and is still being built with neither", () => {
  const area = [{ sources: [{ id: "alpha", name: "Alpha" }] }];
  const tierWith = (...connectors: Catalog["connectors"]) => wallState({ ...BUILT, connectors }, area, { alpha_file: "alpha" });
  const onComputer = { key: "alpha", name: "Alpha", setup: "computer", tier: "development" } as const;
  assert.deepEqual(tierWith(onComputer).tiers, { alpha: "development" });
  assert.deepEqual(tierWith(onComputer, { key: "alpha_file", name: "Alpha (Export)", setup: "file", tier: "development" }).tiers, { alpha: "development" });
  const both = tierWith(onComputer, { key: "alpha_file", name: "Alpha (Export)", setup: "file", tier: "supported" });
  assert.deepEqual([both.tiers, both.files], [{ alpha: "offered" }, ["alpha"]]);
});

test("setupOf reads a connector as the server does, over every shipped manifest", () => {
  const shipped = new URL("../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/", import.meta.url);
  const seen = new Set<Setup>();
  for (const key of readdirSync(shipped)) {
    const file = new URL(`${key}/manifest.json`, shipped);
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    const modality = classifyConnectorSetupModality("", manifest);
    const expected: Setup = modality === "local_collector" ? "computer" : modality === "manual_or_upload" ? "file" : "account";
    assert.equal(setupOf(manifest), expected, `${key}: the server says ${modality}`);
    seen.add(expected);
  }
  assert.deepEqual([...seen].sort(), ["account", "computer", "file"]);
});

/** A fixed "now", so the tests do not depend on the day they run. */
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (ms: number): string => new Date(ms).toISOString();

test("an older live catalog never replaces the built one", () => {
  assert.equal(isNewer({ ...BUILT, generated_at: "2020-01-01T00:00:00Z" }, BUILT, NOW), false);
  const same = { ...BUILT, generated_at: "2026-12-14T00:00:00Z" };
  assert.equal(isNewer(same, same, NOW), true);
  assert.equal(isNewer({ ...BUILT, generated_at: "2026-12-14T00:00:00Z" }, { generated_at: "2026-12-01T00:00:00Z" }, NOW), true);
  // A date that does not parse on either side: the page cannot tell, so it keeps the catalog it was built with.
  for (const bad of ["", "not a date", "2026-13-45", "yesterday"]) {
    assert.equal(isNewer({ ...BUILT, generated_at: bad }, BUILT, NOW), false, `live date ${JSON.stringify(bad)}`);
    assert.equal(isNewer({ ...BUILT, generated_at: "2026-12-14T00:00:00Z" }, { generated_at: bad }, NOW), false, `built date ${JSON.stringify(bad)}`);
  }
  assert.equal(isNewer({ ...BUILT, generated_at: "nope" }, { generated_at: "nope" }, NOW), false);
});

test("a catalog dated in the future is refused: up to a day ahead of now is taken, later is not", () => {
  const built = { generated_at: "2026-12-01T00:00:00Z" };
  assert.equal(isNewer({ ...BUILT, generated_at: at(NOW + DAY) }, built, NOW), true);
  assert.equal(isNewer({ ...BUILT, generated_at: at(NOW + DAY + 1000) }, built, NOW), false);
  assert.equal(isNewer({ ...BUILT, generated_at: "2030-01-01T00:00:00Z" }, built, NOW), false);
  assert.equal(isNewer({ ...BUILT, generated_at: "9999-12-31T00:00:00Z" }, built, NOW), false);
  // Without a clock given it asks the real one: a catalog from next year is refused today.
  assert.equal(isNewer({ ...BUILT, generated_at: at(Date.now() + 365 * DAY) }, built), false);
});

const AREAS = [{ sources: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }] }];
const listing = (generatedAt: string, connectors: Catalog["connectors"]): Catalog => ({ connectors, generated_at: generatedAt, source_commit: "made-up" });
const BUILT_AT = { generated_at: "2026-12-01T00:00:00Z" };

test("a bad newer catalog can never empty the wall: future-dated, empty, and one that lists nothing the wall draws are all refused; an ordinary newer one is taken", () => {
  const yesterday = "2026-12-14T00:00:00Z";
  const listsAlpha: Catalog["connectors"] = [{ key: "alpha", name: "Alpha", setup: "account" as const, tier: "supported" }];
  // The ordinary newer catalog is taken, and its state is the wall's.
  const taken = newerWall(listing(yesterday, listsAlpha), BUILT_AT, AREAS, {}, NOW);
  assert.deepEqual(taken?.tiers, { alpha: "offered" });
  // Future-dated: refused although it lists the wall's service.
  assert.equal(newerWall(listing(at(NOW + 2 * DAY), listsAlpha), BUILT_AT, AREAS, {}, NOW), null);
  // Empty.
  assert.equal(newerWall(listing(yesterday, []), BUILT_AT, AREAS, {}, NOW), null);
  // One that would remove every chip: it lists services, none of which the wall draws (they would only fill "New").
  assert.equal(newerWall(listing(yesterday, [{ key: "gamma", name: "Gamma", setup: "account" as const, tier: "supported" }, { key: "delta", name: "Delta", setup: "account" as const, tier: "development" }]), BUILT_AT, AREAS, {}, NOW), null);
  // Older than the built one, and undated: still refused.
  assert.equal(newerWall(listing("2026-11-01T00:00:00Z", listsAlpha), BUILT_AT, AREAS, {}, NOW), null);
  assert.equal(newerWall(listing("not a date", listsAlpha), BUILT_AT, AREAS, {}, NOW), null);
  // A catalog that lists a service only under another way of collecting it (sameService) still draws the wall's chip, so it is taken.
  assert.deepEqual(newerWall(listing(yesterday, [{ key: "alpha_browser", name: "Alpha (Browser)", setup: "account" as const, tier: "preview" }]), BUILT_AT, AREAS, { alpha_browser: "alpha" }, NOW)?.tiers, { alpha: "offered" });
});

test("a catalog that lists the same key twice gives one extra, with the best tier, not two", () => {
  const twice: Catalog = listing("2026-12-14T00:00:00Z", [
    { key: "gamma", name: "Gamma", setup: "account" as const, tier: "development" },
    { key: "gamma", name: "Gamma", setup: "account" as const, tier: "supported" },
    { key: "gamma", name: "Gamma Pro", setup: "account" as const, tier: "preview" },
    { key: "alpha", name: "Alpha", setup: "account" as const, tier: "development" },
    { key: "alpha", name: "Alpha", setup: "account" as const, tier: "supported" },
  ]);
  const state = wallState(twice, AREAS, {});
  assert.deepEqual(state.extras, [{ key: "gamma", name: "Gamma", tier: "offered" }]);
  assert.deepEqual(state.tiers, { alpha: "offered" });
  assert.deepEqual(state.counts, { development: 0, offered: 2 });
  // Two different keys that are one service by name stay one, as before.
  assert.equal(wallState(listing("2026-12-14T00:00:00Z", [{ key: "delta_a", name: "Delta (A)", setup: "account" as const, tier: "preview" }, { key: "delta_b", name: "Delta (B)", setup: "account" as const, tier: "development" }]), AREAS, {}).extras.length, 1);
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
    connectors: LIFE_AREAS.flatMap((area) => area.sources).map((source) => ({ key: source.id, name: source.name, setup: "account" as const, tier: today.includes(source.id) ? ("supported" as const) : ("development" as const) })),
  };
  const order = wallAreas(LIFE_AREAS, wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers).map((area) => area.title);
  assert.deepEqual(order, ["Conversations", "Money", "Taste", "AI chats", "Social", "Days", "Health", "Work"]);
});

// ------------------------------------------------------------------------------------------ a key that is two different services

test("one key under two names the wall knows as different services is never guessed: the build stops naming the key and both services, in either order", () => {
  const wall = [{ sources: [{ id: "gmail", name: "Gmail" }, { id: "whatsapp", name: "WhatsApp" }] }];
  const entry = (name: string) => ({ key: "zz_both", name, setup: "account" as const, tier: "supported" as const });
  for (const names of [["Gmail (Browser)", "WhatsApp (Web)"], ["WhatsApp (Web)", "Gmail (Browser)"]] as const) {
    const catalog = { connectors: [...names.map(entry), { key: "gmail", name: "Gmail", setup: "account" as const, tier: "supported" as const }], generated_at: "2026-12-14T00:00:00Z", source_commit: "made-up" };
    for (const read of [() => wallState(catalog, wall, {}), () => collapseConnectors(catalog, wall, {})]) {
      assert.throws(read, (error: unknown) => {
        assert.ok(error instanceof AmbiguousKeyError);
        const message = (error as Error).message;
        assert.ok(message.includes("zz_both") && message.includes("gmail") && message.includes("whatsapp"), message);
        assert.ok(message.includes(names[0]) && message.includes(names[1]), message);
        return true;
      });
    }
  }
  // Two names for one service, or one name the wall knows and one it does not, are still one service (not ambiguous).
  const one = { connectors: [entry("Gmail (Browser)"), entry("Gmail (Imap)")], generated_at: "2026-12-14T00:00:00Z", source_commit: "made-up" };
  assert.deepEqual(Object.keys(wallState(one, wall, {}).tiers), ["gmail"]);
  const known = { connectors: [entry("Mail Thing"), entry("WhatsApp (Web)")], generated_at: "2026-12-14T00:00:00Z", source_commit: "made-up" };
  assert.deepEqual(Object.keys(wallState(known, wall, {}).tiers), ["whatsapp"]);
});

test("a newer catalog with such a key is refused whole: the page keeps what it was built with; the same catalog without that key is taken", () => {
  const wall = [{ sources: [{ id: "gmail", name: "Gmail" }, { id: "whatsapp", name: "WhatsApp" }] }];
  const built = { generated_at: "2026-12-01T00:00:00Z" };
  const rows = (names: readonly string[]) => names.map((name) => ({ key: "zz_both", name, setup: "account" as const, tier: "supported" as const }));
  const base = [{ key: "gmail", name: "Gmail", setup: "account" as const, tier: "supported" as const }, { key: "whatsapp", name: "WhatsApp", setup: "account" as const, tier: "supported" as const }];
  const live = (connectors: Catalog["connectors"]): Catalog => ({ connectors, generated_at: "2026-12-14T00:00:00Z", source_commit: "made-up" });
  for (const names of [["Gmail (Browser)", "WhatsApp (Web)"], ["WhatsApp (Web)", "Gmail (Browser)"]]) assert.equal(newerWall(live([...base, ...rows(names)]), built, wall, {}, NOW), null, names.join(" / "));
  assert.notEqual(newerWall(live(base), built, wall, {}, NOW), null);
});
