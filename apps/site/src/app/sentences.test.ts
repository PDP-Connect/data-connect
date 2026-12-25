// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's sentences that name services or kinds of data follow the catalog: one with no service offered is left out, in the build and, one way only,
// in the browser. These hold for any catalog; the reading under the committed catalog is derived from its data, so a refresh never breaks them.

import assert from "node:assert/strict";
import test from "node:test";
import { BUILT_CATALOG, BUILT_SERVICES, BUILT_WALL } from "./built-catalog.tsx";
import { type Catalog, type Setup, wallState } from "./catalog.ts";
import { LIFE_AREAS, SAME_SERVICE, WALL_KINDS } from "./life.ts";
import { catalogOffering, catalogShowing, NINE } from "./made-up-catalogs.ts";
import { kindsAmong, kindsFor, listOf, openingParagraph, type SentenceName, SENTENCES } from "./sentences.ts";
import { liveServices, servicesIn, setLiveServices } from "./stage-live.ts";

const stateOf = (catalog: Catalog) => wallState(catalog, LIFE_AREAS, SAME_SERVICE);
const servicesOf = (catalog: Catalog) => servicesIn(stateOf(catalog));

/** What a sentence reads when the page is built with this catalog. */
const built = (which: SentenceName, catalog: Catalog): string => SENTENCES[which].write(kindsFor(which, servicesOf(catalog)));
const wallFor = (catalog: Catalog): string => built("wall", catalog);

/** What the browser shows after a newer catalog: the kinds the build kept, filtered by what the newer one holds (the store, then the same filter). */
const wallAfterNewer = (builtWith: Catalog, newer: Catalog): string => {
  setLiveServices(stateOf(newer));
  const live = liveServices();
  assert.ok(live);
  return SENTENCES.wall.write(kindsAmong(kindsFor("wall", servicesOf(builtWith)), live.signIn));
};

/** The same catalog with these keys set up this way. */
const setUp = (catalog: Catalog, setup: Setup, keys: readonly string[]): Catalog => ({ ...catalog, connectors: catalog.connectors.map((entry) => (keys.includes(entry.key) ? { ...entry, setup } : entry)) });

const NEWER = "2027-01-01T00:00:00.000Z";
const FIVE = ["chatgpt", "amazon", "whatsapp", "reddit", "uber"];
const paragraphFor = (catalog: Catalog): string => openingParagraph(servicesOf(catalog), stateOf(catalog).counts.offered);

test("the opening paragraph names services a person can add today, how many there are, and says the rest are in development", () => {
  assert.equal(
    paragraphFor(catalogOffering(FIVE)),
    "DataConnect copies your own records from services like ChatGPT, Amazon, WhatsApp, Reddit and Uber onto your own computer, so the AI you choose can answer from them. 5 data sources work today. More are in development.",
  );
  // A service in development is never named, and never counted.
  assert.equal(
    paragraphFor(catalogShowing(["amazon", "steam"], ["uber"])),
    "DataConnect copies your own records from services like Amazon onto your own computer, so the AI you choose can answer from them. 2 data sources work today. More are in development.",
  );
  assert.equal(paragraphFor(catalogOffering([])), "DataConnect copies your own records onto your own computer, so the AI you choose can answer from them. More are in development.");
  // The page's own: the built catalog's number, and only names it offers.
  const { offered } = BUILT_WALL.counts;
  assert.ok(openingParagraph(BUILT_SERVICES, offered).includes(` ${offered} data sources work today. `));
  for (const kind of kindsFor("opening", BUILT_SERVICES)) assert.ok(kind.services.some((id) => BUILT_WALL.tiers[id] === "offered"), kind.words);
});

test("the sentence about exported files names those offered from a file, and is empty with none", () => {
  const files = ["whatsapp", "strava", "google_maps"];
  const all = catalogOffering([...files, "reddit"]);
  assert.equal(built("files", all), "");
  assert.equal(built("files", setUp(all, "file", files)), "WhatsApp, Strava and Google Maps work from a file you export.");
  assert.equal(built("files", setUp(all, "file", files.slice(0, 1))), "WhatsApp works from a file you export.");
  assert.equal(built("files", setUp(catalogShowing(["reddit"], files), "file", files)), "");
  // Every service the page offers from a file is one the sentence names.
  assert.deepEqual(kindsFor("files", BUILT_SERVICES).flatMap((kind) => kind.services).sort(), [...BUILT_SERVICES.files].sort());
});

test("a service that works from a file is not promised a sign-in or a schedule", () => {
  const catalog = catalogOffering(["whatsapp", "amazon"]);
  assert.match(wallFor(catalog), /, such as messages and orders\. /);
  assert.match(wallFor(setUp(catalog, "file", ["whatsapp"])), /, such as orders\. /);
});

test("listOf writes none, one, two and three", () => {
  assert.deepEqual([[], ["a"], ["a", "b"], ["a", "b", "c"]].map(listOf), ["", "a", "a and b", "a, b and c"]);
});

test("built with the nine, the wall's sentence reads exactly as promised", () => {
  assert.equal(wallFor(catalogOffering(NINE)), "Sign in to a service and DataConnect keeps your own copy of what is yours, such as emails, messages, orders, games and chats. Some services update on a schedule. Others update when you choose Sync now.");
});

test("built with the committed catalog, the wall's sentence names exactly the kinds that have a service a person signs in to, in the list's order", () => {
  const holds = (kind: { services: readonly string[] }) => kind.services.some((id) => BUILT_WALL.tiers[id] === "offered" && !BUILT_WALL.files.includes(id));
  assert.deepEqual(kindsFor("wall", BUILT_SERVICES).map((kind) => kind.words), WALL_KINDS.filter(holds).map((kind) => kind.words));
  assert.equal(wallFor(BUILT_CATALOG), SENTENCES.wall.write(kindsFor("wall", BUILT_SERVICES)));
});

test("with nothing offered, the wall's sentence drops its list", () => {
  assert.equal(wallFor(catalogOffering([])), "Sign in to a service and DataConnect keeps your own copy of what is yours. Some services update on a schedule. Others update when you choose Sync now.");
  // A service in development is not offered: it does not hold a kind for the wall's sentence.
  assert.equal(wallFor(catalogShowing([], ["gmail", "steam"])), "Sign in to a service and DataConnect keeps your own copy of what is yours. Some services update on a schedule. Others update when you choose Sync now.");
});

test("one kind, and every kind: lists of one, and the list's order is kept", () => {
  assert.equal(wallFor(catalogOffering(["steam"])), "Sign in to a service and DataConnect keeps your own copy of what is yours, such as games. Some services update on a schedule. Others update when you choose Sync now.");
  assert.equal(wallFor(catalogOffering(["whatsapp", "uber"])), "Sign in to a service and DataConnect keeps your own copy of what is yours, such as messages and orders. Some services update on a schedule. Others update when you choose Sync now.");
});

test("a newer catalog that drops Gmail takes emails out of the wall's sentence, and nothing else", () => {
  assert.equal(
    wallAfterNewer(catalogOffering(NINE), catalogOffering(NINE.filter((key) => key !== "gmail"), NEWER)),
    "Sign in to a service and DataConnect keeps your own copy of what is yours, such as messages, orders, games and chats. Some services update on a schedule. Others update when you choose Sync now.",
  );
});

test("a newer catalog that adds a service changes nothing, and never brings back a kind the build left out", () => {
  const nine = wallFor(catalogOffering(NINE));
  assert.equal(wallAfterNewer(catalogOffering(NINE), catalogOffering([...NINE, "whatsapp", "uber", "perplexity", "doordash"], NEWER)), nine);
  assert.equal(wallAfterNewer(catalogOffering(NINE), catalogOffering(NINE, NEWER)), nine);
  // Built without Steam and Gmail, the page has no "games" or "emails"; a newer catalog that offers both leaves them out.
  const without = NINE.filter((key) => key !== "steam" && key !== "gmail");
  assert.equal(wallAfterNewer(catalogOffering(without), catalogOffering(NINE, NEWER)), wallFor(catalogOffering(without)));
  assert.equal(wallFor(catalogOffering(without)), "Sign in to a service and DataConnect keeps your own copy of what is yours, such as messages, orders and chats. Some services update on a schedule. Others update when you choose Sync now.");
});

test("the description a search result or a pasted link shows is the opening paragraph from the build, not a second one typed beside it", async () => {
  const { readFileSync } = await import("node:fs");
  const layout = readFileSync(new URL("./(site)/layout.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(layout, /DataConnect copies your/u, "layout.tsx types its own list of services");
  assert.match(layout, /description: `\$\{openingParagraph\(BUILT_SERVICES, BUILT_WALL\.counts\.offered\)\} Free and open source\.`/u);
});
