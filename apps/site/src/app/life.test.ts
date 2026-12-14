// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page may only show a source the app ships. These checks read the shipped connector manifests and fail
// when the page names a source that is not there, shows one twice, or leaves a shipped one out.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_CATALOG, BUILT_WALL, Count, STAGE_SERVICES, stageServices } from "./built-catalog.tsx";
import { type Catalog, readCatalog, wallState } from "./catalog.ts";
import { LIFE_AREAS, momentsOffered, OPENING_KINDS, SAME_SERVICE, servicesOf, WALL_KINDS } from "./life.ts";
import { catalogOffering, NINE } from "./made-up-catalogs.ts";
import { stageMoments } from "./moments.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const SHIPPED = join(HERE, "../../../../reference-implementation/test/fixtures/shipped-manifests/connectors");
const PENDING = join(HERE, "../pending-manifests");

/** Every connector key with a manifest: shipped, or waiting to be published (pending-manifests). */
const known = new Set([
  ...readdirSync(SHIPPED).filter((key) => existsSync(join(SHIPPED, key, "manifest.json"))),
  ...readdirSync(PENDING).map((file) => file.replace(/\.json$/, "")),
]);
const shown = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));

/** The tabs of the cards the opening shows when it is built with this catalog: the same offered services the marks come from. */
const tabsShownWith = async (catalog: Catalog): Promise<string[]> =>
  momentsOffered(await stageMoments(), stageServices(LIFE_AREAS, wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers)).map((moment) => moment.tab);

const SIX = ["Friends", "Play", "Money", "Memory", "Your year", "Work"];

test("every source on the page is a connector with a manifest", async () => {
  const ids = [...shown, ...STAGE_SERVICES.map((source) => source.id), ...(await stageMoments()).flatMap(servicesOf)];
  assert.deepEqual(ids.filter((id) => !known.has(id)), []);
});

test("the wall shows each source once", () => {
  assert.deepEqual(shown.filter((id, index) => shown.indexOf(id) !== index), []);
});

test("every connector in the committed catalog has a place: on the wall, or as a second way to collect a service on it", () => {
  // Whoever refreshes public/catalog.json places each new service in LIFE_AREAS (or SAME_SERVICE) here.
  const catalog = readCatalog(JSON.parse(readFileSync(join(HERE, "../../public/catalog.json"), "utf8")));
  assert.deepEqual(catalog.connectors.map((connector) => connector.key).filter((key) => !shown.includes(key) && !(SAME_SERVICE[key] && shown.includes(SAME_SERVICE[key]))), []);
});

test("the numbers in the page's copy are the catalog's", () => {
  const counts = wallState(BUILT_CATALOG, LIFE_AREAS, SAME_SERVICE).counts;
  assert.deepEqual(BUILT_WALL.counts, counts);
  assert.equal(renderToStaticMarkup(createElement(Count, { tier: "offered" })), `<span class="site-count" data-count="offered">${counts.offered}</span>`);
  assert.equal(renderToStaticMarkup(createElement(Count, { tier: "development" })), `<span class="site-count" data-count="development">${counts.development}</span>`);
  // The page writes no service count by hand: every one is a <Count>.
  const page = readFileSync(join(HERE, "(site)", "page.tsx"), "utf8") + readFileSync(join(HERE, "count-lines.tsx"), "utf8");
  assert.deepEqual(page.match(/\b\d+\s+(?:services|sources)\b/g), null);
  // The line under the opening sentence (written for some and for none) and the legend: two counts of offered, three of development.
  assert.equal(page.match(/<Count counts=\{counts\} tier="offered" \/>/g)?.length, 2);
  assert.equal(page.match(/<Count counts=\{counts\} tier="development" \/>/g)?.length, 3);
});

test("every shipped connector is on the wall, or is a second way to collect a source that is", () => {
  const shipped = readdirSync(SHIPPED).filter((key) => existsSync(join(SHIPPED, key, "manifest.json")));
  assert.deepEqual(shipped.filter((key) => !shown.includes(key) && !(SAME_SERVICE[key] && shown.includes(SAME_SERVICE[key]))), []);
});

test("the marks around the opening's card are exactly the wall's offered services, in the wall's order", () => {
  const offered = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id)).filter((id) => BUILT_WALL.tiers[id] === "offered");
  assert.deepEqual(STAGE_SERVICES.map((source) => source.id), offered);
  assert.deepEqual(STAGE_SERVICES.map((source) => source.id).filter((id) => !shown.includes(id)), []);
  // Every offered service is counted by the legend, so the marks and the count cannot disagree.
  assert.equal(STAGE_SERVICES.length, BUILT_WALL.counts.offered - BUILT_WALL.extras.filter((extra) => extra.tier === "offered").length);
});

test("no card the opening shows names a service its catalog does not offer, and every such service has a mark on the stage", async () => {
  const everything = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));
  const catalogs: [string, Catalog][] = [
    ["the one the page is built with", BUILT_CATALOG],
    ["the nine", catalogOffering(NINE)],
    ["every service there is", catalogOffering(everything)],
    ["nothing", catalogOffering([])],
    ["only Steam and Gmail", catalogOffering(["steam", "gmail"])],
  ];
  for (const [what, catalog] of catalogs) {
    const tiers = wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers;
    const offered = stageServices(LIFE_AREAS, tiers);
    const marks = offered.map((source) => source.id);
    for (const moment of momentsOffered(await stageMoments(), offered)) {
      const ids = servicesOf(moment);
      assert.deepEqual(ids.filter((id) => tiers[id] !== "offered"), [], `${what}: ${moment.tab} names a service the catalog does not offer`);
      assert.deepEqual(ids.filter((id) => !marks.includes(id)), [], `${what}: ${moment.tab} names a service with no mark to wake`);
    }
  }
  // On the real built catalog the marks are STAGE_SERVICES itself.
  for (const moment of momentsOffered(await stageMoments(), STAGE_SERVICES)) assert.deepEqual(servicesOf(moment).filter((id) => BUILT_WALL.tiers[id] !== "offered"), [], moment.tab);
});

test("the stage's cards are the six drawn from the records, each with its own key and tab, and nothing else exists to show", async () => {
  const cards = await stageMoments();
  assert.deepEqual(cards.map((moment) => moment.tab), SIX);
  assert.deepEqual(cards.map((moment) => moment.key), ["friends", "play", "money", "memory", "year", "work"]);
  assert.equal(new Set(cards.map((moment) => moment.key)).size, cards.length);
});

test("a card is shown when every service it draws on is offered: the nine give exactly the six, in order", async () => {
  assert.deepEqual(await tabsShownWith(catalogOffering(NINE)), SIX);
});

test("a catalog that offers every service there is shows exactly the six: no other card exists", async () => {
  const everything = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));
  assert.deepEqual(await tabsShownWith(catalogOffering(everything)), SIX);
});

test("a catalog without one service drops exactly the cards that draw on it and the rest keep their order", async () => {
  assert.deepEqual(await tabsShownWith(catalogOffering(NINE.filter((key) => key !== "steam"))), ["Friends", "Money", "Memory", "Your year", "Work"]);
  assert.deepEqual(await tabsShownWith(catalogOffering(NINE.filter((key) => key !== "gmail"))), ["Play", "Money", "Your year"]);
  assert.deepEqual(await tabsShownWith(catalogOffering(NINE.filter((key) => key !== "ynab"))), ["Friends", "Play", "Memory", "Your year"]);
});

test("the catalog the page is built with shows exactly the cards whose every service the wall marks as offered", async () => {
  const shown = momentsOffered(await stageMoments(), STAGE_SERVICES);
  const expected = (await stageMoments()).filter((moment) => servicesOf(moment).every((id) => BUILT_WALL.tiers[id] === "offered"));
  assert.deepEqual(shown.map((moment) => moment.key), expected.map((moment) => moment.key));
  assert.deepEqual(shown.map((moment) => moment.tab), await tabsShownWith(BUILT_CATALOG));
});

test("with no card the opening draws no stage and keeps Star on GitHub among the buttons", () => {
  const page = readFileSync(join(HERE, "(site)", "page.tsx"), "utf8");
  assert.match(page, /data-stage=\{moments\.length === 0 \? "none" : undefined\}/);
  assert.match(page, /\{moments\.length > 0 \? \(\s*<>\s*<figure className="site-open__picture/);
  assert.match(readFileSync(join(HERE, "../styles/site.css"), "utf8"), /\.site-open\[data-stage="none"\] \[data-star="row"\] \{\s*display: inline-flex;/);
  // The words "in development" are written once: the page, the live catalog and the stylesheet take them from IN_DEVELOPMENT.
  assert.deepEqual(page.match(/in development/g), null);
  assert.deepEqual(readFileSync(join(HERE, "live-catalog.tsx"), "utf8").match(/, in development/g), null);
});

// Replaced: "every kind of data the opening sentence names is held by a service offered today" and the same for the wall's sentence. Those held only for a
// catalog that happened to offer a service of every kind. The rule now holds for any catalog (a kind with no offered service is left out of its
// sentence): see sentences.test.ts. What stays here is that every service a kind names is on the wall, and that the page writes both sentences from the lists.
test("every service a kind of data names is on the wall, and the page writes both sentences from the lists through the one filter", () => {
  for (const kind of [...OPENING_KINDS, ...WALL_KINDS]) assert.deepEqual(kind.services.filter((id) => !shown.includes(id)), [], `"${kind.words}" names a service the wall does not have`);
  const page = readFileSync(join(HERE, "(site)", "page.tsx"), "utf8");
  assert.match(page, /<KindsSentence kinds=\{kindsOffered\(OPENING_KINDS, BUILT_OFFERED\)\} which="opening" \/>/);
  assert.match(page, /<KindsSentence kinds=\{kindsOffered\(WALL_KINDS, BUILT_OFFERED\)\} which="wall" \/>/);
  assert.deepEqual(OPENING_KINDS.map((kind) => kind.words), ["email", "group chats", "money", "orders", "AI chats"]);
  assert.deepEqual(WALL_KINDS.map((kind) => kind.words), ["email", "message", "order", "game", "chat"]);
});
