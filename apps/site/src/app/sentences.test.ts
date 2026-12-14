// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's two sentences that list kinds of data follow the catalog: a kind with no service offered is left out, in the build and, one way only,
// in the browser. These hold for any catalog; the reading under the committed catalog is derived from its data, so a refresh never breaks them.

import assert from "node:assert/strict";
import test from "node:test";
import { BUILT_OFFERED, BUILT_WALL } from "./built-catalog.tsx";
import { type Catalog, wallState } from "./catalog.ts";
import { LIFE_AREAS, OPENING_KINDS, SAME_SERVICE, WALL_KINDS } from "./life.ts";
import { catalogOffering, NINE } from "./made-up-catalogs.ts";
import { kindsOffered, openingSentence, wallSentence } from "./sentences.ts";
import { liveOffered, offeredIds, setLiveOffered } from "./stage-live.ts";

const offeredBy = (catalog: Catalog): ReadonlySet<string> => new Set(offeredIds(wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers));

/** What both sentences read when the page is built with this catalog. */
const builtFor = (catalog: Catalog) => {
  const offered = offeredBy(catalog);
  return { opening: openingSentence(kindsOffered(OPENING_KINDS, offered)), wall: wallSentence(kindsOffered(WALL_KINDS, offered)) };
};

/** What the browser shows after a newer catalog: the kinds the build kept, filtered by what the newer one offers (the store, then the same filter). */
const afterNewer = (builtWith: Catalog, newer: Catalog) => {
  setLiveOffered(offeredIds(wallState(newer, LIFE_AREAS, SAME_SERVICE).tiers));
  const live = liveOffered();
  const built = offeredBy(builtWith);
  return { opening: openingSentence(kindsOffered(kindsOffered(OPENING_KINDS, built), live)), wall: wallSentence(kindsOffered(kindsOffered(WALL_KINDS, built), live)) };
};

const NEWER = "2027-01-01T00:00:00.000Z";

test("built with the nine, the opening and the wall's sentence read exactly as promised", () => {
  assert.deepEqual(builtFor(catalogOffering(NINE)), {
    opening: "DataConnect gathers your email, group chats, money, orders and AI chats onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.",
    wall: "Sign in to a service once and DataConnect keeps your own copy of what is yours: every email, message, order, game and chat, kept current on a schedule you set.",
  });
});

test("built with the catalog the page is built with (the committed one), each sentence names exactly the kinds that have a service offered in it, in the lists' order", () => {
  const holds = (kind: { services: readonly string[] }) => kind.services.some((id) => BUILT_WALL.tiers[id] === "offered");
  const list = (kinds: readonly { words: string; services: readonly string[] }[]) => kinds.filter(holds).map((kind) => kind.words);
  const words = list(OPENING_KINDS);
  // The services the built catalog offers, through the same one definition of "offered" the wall counts with.
  const offered = BUILT_OFFERED;
  assert.deepEqual(kindsOffered(OPENING_KINDS, offered).map((kind) => kind.words), words);
  assert.deepEqual(kindsOffered(WALL_KINDS, offered).map((kind) => kind.words), list(WALL_KINDS));
  const written = words.length === 0 ? "data" : words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  assert.equal(openingSentence(kindsOffered(OPENING_KINDS, offered)), `DataConnect gathers your ${written} onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.`);
  // No kind is named that no offered service holds.
  for (const kind of OPENING_KINDS) assert.equal(kindsOffered(OPENING_KINDS, offered).includes(kind), holds(kind), kind.words);
});

test("with nothing offered, the opening names no kind and the wall's sentence drops its list", () => {
  assert.deepEqual(builtFor(catalogOffering([])), {
    opening: "DataConnect gathers your data onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.",
    wall: "Sign in to a service once and DataConnect keeps your own copy of what is yours, kept current on a schedule you set.",
  });
});

test("one kind, and every kind: lists of one, and the lists' order is kept", () => {
  assert.equal(builtFor(catalogOffering(["gmail"])).opening, "DataConnect gathers your email onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.");
  assert.equal(builtFor(catalogOffering(["steam"])).wall, "Sign in to a service once and DataConnect keeps your own copy of what is yours: every game, kept current on a schedule you set.");
  // Each kind is held by any one of its services.
  assert.equal(builtFor(catalogOffering(["whatsapp", "uber"])).opening, "DataConnect gathers your group chats and orders onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.");
});

test("a newer catalog that drops Gmail takes email out of both sentences, and nothing else", () => {
  const without = afterNewer(catalogOffering(NINE), catalogOffering(NINE.filter((key) => key !== "gmail"), NEWER));
  assert.equal(without.opening, "DataConnect gathers your group chats, money, orders and AI chats onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.");
  assert.equal(without.wall, "Sign in to a service once and DataConnect keeps your own copy of what is yours: every message, order, game and chat, kept current on a schedule you set.");
});

test("a newer catalog that adds a service changes nothing, and never brings back a kind the build left out", () => {
  const nine = builtFor(catalogOffering(NINE));
  assert.deepEqual(afterNewer(catalogOffering(NINE), catalogOffering([...NINE, "whatsapp", "uber", "perplexity", "doordash"], NEWER)), nine);
  assert.deepEqual(afterNewer(catalogOffering(NINE), catalogOffering(NINE, NEWER)), nine);
  // Built without Steam and Gmail, the page has no "game" or "email"; a newer catalog that offers both leaves them out.
  const without = NINE.filter((key) => key !== "steam" && key !== "gmail");
  assert.deepEqual(afterNewer(catalogOffering(without), catalogOffering(NINE, NEWER)), builtFor(catalogOffering(without)));
  assert.equal(builtFor(catalogOffering(without)).wall, "Sign in to a service once and DataConnect keeps your own copy of what is yours: every message, order and chat, kept current on a schedule you set.");
});

test("with no newer catalog the filter keeps every kind, so the built sentence stands", () => {
  assert.deepEqual(kindsOffered(OPENING_KINDS, null), [...OPENING_KINDS]);
});

test("the description a search result or a pasted link shows is the opening sentence, not a second sentence typed beside it", async () => {
  const { readFileSync } = await import("node:fs");
  const layout = readFileSync(new URL("./(site)/layout.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(layout, /gathers your/u, "layout.tsx types its own list of kinds");
  assert.match(layout, /description: `\$\{openingSentence\(kindsOffered\(OPENING_KINDS, BUILT_OFFERED\)\)\} Free and open source\.`/u);
});
