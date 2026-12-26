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
import { asBuilt, BUILT_CATALOG, BUILT_SERVICES, BUILT_WALL, Count, STAGE_SERVICES, stageServices } from "./built-catalog.tsx";
import { type Catalog, readCatalog, wallState } from "./catalog.ts";
import { DevelopmentLine } from "./development-line.tsx";
import { DESIGN_MOMENTS, LIFE_AREAS, MARK_REPLACEMENTS, momentsOnWall, offeredFirst, OPENING_KINDS, openingMarks, SAME_SERVICE, servicesOf, sourcesOf, STAGE_TILES, STAGE_TILES_LEFT_OUT, WALL_KINDS } from "./life.ts";
import { catalogOffering, catalogShowing } from "./made-up-catalogs.ts";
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

/** The tabs of the cards the opening shows when it is built with this catalog: a card shows when every service it draws on is on the wall, offered or in development. */
const tabsShownWith = async (catalog: Catalog): Promise<string[]> =>
  momentsOnWall(await stageMoments(), new Set(Object.keys(wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers))).map((moment) => moment.tab);

const SIX = ["Friends", "Health", "Money", "Memory", "Your year", "Work"];
/** Every service the six cards draw on. */
const CARD_SERVICES = ["google_calendar", "whatsapp", "venmo", "netflix_export", "oura", "doordash", "ynab", "amazon", "chatgpt", "gmail", "strava", "github", "spotify", "claude_code"];
const everything = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));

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
  // The opening paragraph and the legend count the offered; the legend counts the in development too.
  assert.equal(page.match(/<Count counts=\{counts\} tier="offered" \/>/g)?.length, 2);
  assert.equal(page.match(/<Count counts=\{counts\} tier="development" \/>/g)?.length, 1);
});

test("every shipped connector is on the wall, or is a second way to collect a source that is", () => {
  const shipped = readdirSync(SHIPPED).filter((key) => existsSync(join(SHIPPED, key, "manifest.json")));
  assert.deepEqual(shipped.filter((key) => !shown.includes(key) && !(SAME_SERVICE[key] && shown.includes(SAME_SERVICE[key]))), []);
});

test("the opening's marks are the thirty of 9 December where the wall has them; Slack, and any other mark the wall lacks, give way to the next unused replacement", () => {
  const marks = STAGE_SERVICES.map((source) => source.id);
  assert.equal(marks.length, 30);
  assert.equal(new Set(marks).size, 30);
  // Every mark is a service the wall shows, offered or in development.
  assert.deepEqual(marks.filter((id) => BUILT_WALL.tiers[id] === undefined), []);
  assert.equal(STAGE_TILES.length, 30);
  // Slack is left out; its place takes the first replacement. Signal is not on the wall of the pinned catalog and gives its place to the next.
  assert.ok(STAGE_TILES_LEFT_OUT.has("slack"));
  assert.deepEqual(marks.filter((id) => id === "slack"), []);
  const onWall = (id: string) => BUILT_WALL.tiers[id] !== undefined;
  for (const [index, id] of STAGE_TILES.entries()) {
    if (STAGE_TILES_LEFT_OUT.has(id) || !onWall(id)) assert.ok(MARK_REPLACEMENTS.includes(marks[index] ?? ""), `place ${index} (${id}) is held by ${marks[index]}`);
    else assert.equal(marks[index], id, `place ${index}`);
  }
});

test("openingMarks keeps a Dec 9 mark where its service is usable, and gives the next unused replacement to any place whose service is left out, off the wall or without an icon", () => {
  const tiles = openingMarks(() => true);
  assert.deepEqual(tiles.filter((id) => id === "slack"), []);
  assert.equal(tiles[STAGE_TILES.indexOf("slack")], MARK_REPLACEMENTS[0]);
  // Two more places lose their service: with Slack's, the three take the first three replacements, in the order of the places (Whoop's place comes before Signal's).
  const fewer = openingMarks((id) => id !== "signal" && id !== "whoop");
  assert.equal(fewer[STAGE_TILES.indexOf("whoop")], MARK_REPLACEMENTS[1]);
  assert.equal(fewer[STAGE_TILES.indexOf("signal")], MARK_REPLACEMENTS[2]);
  assert.equal(new Set(fewer).size, 30);
  // A replacement with no icon is skipped for the next.
  const noIcon = openingMarks((id) => id !== "perplexity");
  assert.equal(noIcon[STAGE_TILES.indexOf("slack")], MARK_REPLACEMENTS[1]);
});

test("no card the opening shows names a service the catalog does not list at all, and every such service has a mark on the stage (at the thirty)", async () => {
  const catalogs: [string, Catalog][] = [
    ["the one the page is built with", BUILT_CATALOG],
    ["every card service offered", catalogOffering(CARD_SERVICES)],
    ["every card service in development", catalogShowing([], CARD_SERVICES)],
    ["every service there is", catalogOffering(everything)],
    ["nothing", catalogOffering([])],
    ["only Steam and Gmail", catalogOffering(["steam", "gmail"])],
  ];
  for (const [what, catalog] of catalogs) {
    const tiers = wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers;
    const marks = stageServices(LIFE_AREAS, tiers).map((source) => source.id);
    for (const moment of momentsOnWall(await stageMoments(), new Set(Object.keys(tiers)))) {
      const ids = servicesOf(moment);
      assert.deepEqual(ids.filter((id) => tiers[id] === undefined), [], `${what}: ${moment.tab} names a service the catalog does not list`);
      // A card's service has a mark whenever the thirty hold it (the committed catalog holds every one).
      if (catalog === BUILT_CATALOG) assert.deepEqual(ids.filter((id) => !marks.includes(id)), [], `${what}: ${moment.tab} names a service with no mark to wake`);
    }
  }
});

test("the stage's cards are the six, in order: four written by hand, and two drawn from the example person's records, each with its own key and tab", async () => {
  const cards = await stageMoments();
  assert.deepEqual(cards.map((moment) => moment.tab), SIX);
  assert.deepEqual(cards.map((moment) => moment.key), ["friends", "health", "money", "memory", "year", "work"]);
  assert.equal(new Set(cards.map((moment) => moment.key)).size, cards.length);
  assert.deepEqual(DESIGN_MOMENTS.map((moment) => moment.key), ["friends", "health", "year", "work"]);
});

test("a card is shown when every service it draws on is on the wall, offered or in development: all of them offered, or all in development, give exactly the six, in order", async () => {
  assert.deepEqual(await tabsShownWith(catalogOffering(CARD_SERVICES)), SIX);
  assert.deepEqual(await tabsShownWith(catalogShowing([], CARD_SERVICES)), SIX);
  assert.deepEqual(await tabsShownWith(catalogShowing(["ynab", "gmail"], CARD_SERVICES.filter((id) => id !== "ynab" && id !== "gmail"))), SIX);
});

test("a catalog without one service altogether drops exactly the cards that draw on it and the rest keep their order", async () => {
  const without = (id: string) => catalogShowing([], CARD_SERVICES.filter((key) => key !== id));
  assert.deepEqual(await tabsShownWith(without("oura")), ["Friends", "Money", "Memory", "Your year", "Work"]);
  assert.deepEqual(await tabsShownWith(without("github")), ["Friends", "Health", "Money", "Memory"]);
  assert.deepEqual(await tabsShownWith(without("ynab")), ["Friends", "Health", "Memory", "Your year", "Work"]);
  assert.deepEqual(await tabsShownWith(without("gmail")), ["Friends", "Health", "Money", "Your year", "Work"]);
});

test("the catalog the page is built with shows exactly the cards whose every service the wall shows, in either tier", async () => {
  const shown = momentsOnWall(await stageMoments(), new Set(Object.keys(BUILT_WALL.tiers)));
  const expected = (await stageMoments()).filter((moment) => servicesOf(moment).every((id) => BUILT_WALL.tiers[id] !== undefined));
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

test("every kind a sentence can name is held by services that have a place on the wall, and the page writes each sentence from its own list", () => {
  for (const kind of [...OPENING_KINDS, ...WALL_KINDS]) assert.deepEqual(kind.services.filter((id) => !shown.includes(id)), [], `"${kind.words}" names a service the wall does not have`);
  assert.deepEqual(OPENING_KINDS.map((kind) => kind.words), ["ChatGPT", "Amazon", "WhatsApp", "Reddit", "Uber"]);
  assert.deepEqual(WALL_KINDS.map((kind) => kind.words), ["emails", "messages", "orders", "games", "chats"]);
  const page = readFileSync(join(HERE, "(site)", "page.tsx"), "utf8") + readFileSync(join(HERE, "count-lines.tsx"), "utf8");
  for (const which of ["opening", "wall", "files"]) assert.ok(page.includes(`<KindsSentence kinds={builtKinds("${which}")} which="${which}" />`), which);
});

test("cards a person can get today come first, and the rest keep their order", async () => {
  const cards = await stageMoments();
  const tabs = (offered: readonly string[]) => offeredFirst(cards, new Set(offered)).map((card) => card.tab);
  assert.deepEqual(tabs([]), SIX);
  assert.deepEqual(tabs(CARD_SERVICES), SIX);
  assert.deepEqual(tabs(["claude_code", "github", "ynab", "amazon"]), ["Money", "Work", "Friends", "Health", "Memory", "Your year"]);
});

test("a card with a service in development says which, by name; a card with none says nothing", async () => {
  const line = (services: Parameters<typeof DevelopmentLine>[0]["services"]) => renderToStaticMarkup(createElement(DevelopmentLine, { services }));
  assert.equal(line([{ id: "a", name: "Alpha", offered: false }, { id: "b", name: "Beta", offered: true }]), "<p>Alpha is in development.</p>");
  assert.equal(line([{ id: "a", name: "Alpha", offered: false }, { id: "c", name: "Gamma", offered: false }]), "<p>Alpha and Gamma are in development.</p>");
  assert.equal(line([{ id: "b", name: "Beta", offered: true }]), "");
  for (const card of await stageMoments()) {
    const names = sourcesOf(card).filter((source) => !BUILT_SERVICES.offered.has(source.id)).map((source) => source.name);
    const said = line(asBuilt(sourcesOf(card)));
    assert.equal(said === "", names.length === 0, card.tab);
    for (const name of names) assert.ok(said.includes(name), `${card.tab}: ${name}`);
  }
});
