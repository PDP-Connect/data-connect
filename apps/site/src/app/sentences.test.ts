// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The wall's sentence that lists kinds of data follows the catalog: a kind with no service offered is left out, in the build and, one way only,
// in the browser. The opening paragraph does not: its five kinds are fixed words and it counts every service the wall shows. These hold for any
// catalog; the reading under the committed catalog is derived from its data, so a refresh never breaks them.

import assert from "node:assert/strict";
import test from "node:test";
import { BUILT_CATALOG, BUILT_OFFERED, BUILT_WALL } from "./built-catalog.tsx";
import { type Catalog, countOf, wallState } from "./catalog.ts";
import { LIFE_AREAS, OPENING_KINDS, SAME_SERVICE, WALL_KINDS } from "./life.ts";
import { catalogOffering, catalogShowing, NINE } from "./made-up-catalogs.ts";
import { kindsOffered, OPENING, openingParagraph, wallSentence } from "./sentences.ts";
import { liveServices, offeredIds, setLiveServices } from "./stage-live.ts";

const tiersOf = (catalog: Catalog) => wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers;
const offeredBy = (catalog: Catalog): ReadonlySet<string> => new Set(offeredIds(tiersOf(catalog)));

/** What the wall's sentence reads when the page is built with this catalog. */
const wallFor = (catalog: Catalog): string => wallSentence(kindsOffered(WALL_KINDS, offeredBy(catalog)));

/** What the browser shows after a newer catalog: the kinds the build kept, filtered by what the newer one offers (the store, then the same filter). */
const wallAfterNewer = (builtWith: Catalog, newer: Catalog): string => {
  setLiveServices(tiersOf(newer));
  const live = liveServices();
  return wallSentence(kindsOffered(kindsOffered(WALL_KINDS, offeredBy(builtWith)), live?.offered ?? null));
};

const NEWER = "2027-01-01T00:00:00.000Z";

test("the opening paragraph reads exactly as ruled, with the number of services the wall shows", () => {
  assert.equal(
    openingParagraph(55),
    "DataConnect gathers your messages, health, money, music and code from 55 services onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.",
  );
  assert.equal(OPENING.before + "7" + OPENING.after, openingParagraph(7));
  // The number is the catalog's: every service the wall shows, offered or in development.
  const counts = BUILT_WALL.counts;
  assert.equal(openingParagraph(countOf(counts, "total")).includes(` from ${counts.offered + counts.development} services `), true);
});

test("the opening's five kinds are fixed words: no catalog takes one out", () => {
  assert.deepEqual(OPENING_KINDS.map((kind) => kind.words), ["messages", "health", "money", "music", "code"]);
  for (const catalog of [catalogOffering([]), catalogOffering(["gmail"]), catalogShowing([], ["steam"])]) {
    const total = countOf(wallState(catalog, LIFE_AREAS, SAME_SERVICE).counts, "total");
    assert.match(openingParagraph(total), /^DataConnect gathers your messages, health, money, music and code from \d+ services onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it\.$/u);
  }
});

test("built with the nine, the wall's sentence reads exactly as promised", () => {
  assert.equal(wallFor(catalogOffering(NINE)), "Sign in to a service once and DataConnect keeps your own copy of what is yours: every email, message, order, game and chat, kept current on a schedule you set.");
});

test("built with the catalog the page is built with (the committed one), the wall's sentence names exactly the kinds that have a service offered in it, in the list's order", () => {
  const holds = (kind: { services: readonly string[] }) => kind.services.some((id) => BUILT_WALL.tiers[id] === "offered");
  assert.deepEqual(kindsOffered(WALL_KINDS, BUILT_OFFERED).map((kind) => kind.words), WALL_KINDS.filter(holds).map((kind) => kind.words));
  for (const kind of WALL_KINDS) assert.equal(kindsOffered(WALL_KINDS, BUILT_OFFERED).includes(kind), holds(kind), kind.words);
  // The page's own wall sentence is the one built from the built catalog.
  assert.equal(wallFor(BUILT_CATALOG), wallSentence(kindsOffered(WALL_KINDS, BUILT_OFFERED)));
});

test("with nothing offered, the wall's sentence drops its list", () => {
  assert.equal(wallFor(catalogOffering([])), "Sign in to a service once and DataConnect keeps your own copy of what is yours, kept current on a schedule you set.");
  // A service in development is not offered: it does not hold a kind for the wall's sentence.
  assert.equal(wallFor(catalogShowing([], ["gmail", "steam"])), "Sign in to a service once and DataConnect keeps your own copy of what is yours, kept current on a schedule you set.");
});

test("one kind, and every kind: lists of one, and the list's order is kept", () => {
  assert.equal(wallFor(catalogOffering(["steam"])), "Sign in to a service once and DataConnect keeps your own copy of what is yours: every game, kept current on a schedule you set.");
  assert.equal(wallFor(catalogOffering(["whatsapp", "uber"])), "Sign in to a service once and DataConnect keeps your own copy of what is yours: every message and order, kept current on a schedule you set.");
});

test("a newer catalog that drops Gmail takes email out of the wall's sentence, and nothing else", () => {
  assert.equal(
    wallAfterNewer(catalogOffering(NINE), catalogOffering(NINE.filter((key) => key !== "gmail"), NEWER)),
    "Sign in to a service once and DataConnect keeps your own copy of what is yours: every message, order, game and chat, kept current on a schedule you set.",
  );
});

test("a newer catalog that adds a service changes nothing, and never brings back a kind the build left out", () => {
  const nine = wallFor(catalogOffering(NINE));
  assert.equal(wallAfterNewer(catalogOffering(NINE), catalogOffering([...NINE, "whatsapp", "uber", "perplexity", "doordash"], NEWER)), nine);
  assert.equal(wallAfterNewer(catalogOffering(NINE), catalogOffering(NINE, NEWER)), nine);
  // Built without Steam and Gmail, the page has no "game" or "email"; a newer catalog that offers both leaves them out.
  const without = NINE.filter((key) => key !== "steam" && key !== "gmail");
  assert.equal(wallAfterNewer(catalogOffering(without), catalogOffering(NINE, NEWER)), wallFor(catalogOffering(without)));
  assert.equal(wallFor(catalogOffering(without)), "Sign in to a service once and DataConnect keeps your own copy of what is yours: every message, order and chat, kept current on a schedule you set.");
});

test("with no newer catalog the filter keeps every kind, so the built sentence stands", () => {
  assert.deepEqual(kindsOffered(WALL_KINDS, null), [...WALL_KINDS]);
});

test("the description a search result or a pasted link shows is the opening paragraph with its number from the build, not a second sentence typed beside it", async () => {
  const { readFileSync } = await import("node:fs");
  const layout = readFileSync(new URL("./(site)/layout.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(layout, /gathers your/u, "layout.tsx types its own list of kinds");
  assert.match(layout, /description: `\$\{openingParagraph\(countOf\(BUILT_WALL\.counts, "total"\)\)\} Free and open source\.`/u);
});
