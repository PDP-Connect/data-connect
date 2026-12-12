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
import { BUILT_CATALOG, BUILT_WALL, Count, STAGE_SERVICES } from "./built-catalog.tsx";
import { readCatalog, wallState } from "./catalog.ts";
import { IN_DEVELOPMENT } from "./catalog.ts";
import { EARLY_MOMENTS, LIFE_AREAS, momentsWithEarly, OPENING_KINDS, type StageMoment, SAME_SERVICE, WALL_KINDS } from "./life.ts";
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

/** Every service a card names: its sources, its rows and its figures. */
const named = (moment: StageMoment): string[] => [
  ...moment.sources.map((source) => source.id),
  ...(moment.rows ?? []).map((row) => row.id),
  ...(moment.stats ?? []).map((stat) => stat.source.id),
];

test("every source on the page is a connector with a manifest", async () => {
  const ids = [...shown, ...STAGE_SERVICES.map((source) => source.id), ...[...(await stageMoments()), ...EARLY_MOMENTS].flatMap(named)];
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
  const page = readFileSync(join(HERE, "page.tsx"), "utf8");
  assert.deepEqual(page.match(/\b\d+\s+(?:services|sources)\b/g), null);
  assert.equal(page.match(/<Count tier="offered" \/>/g)?.length, 2);
  assert.equal(page.match(/<Count tier="development" \/>/g)?.length, 2);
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

test("every service the stage's six cards name is offered today and has a mark on the stage", async () => {
  const marks = STAGE_SERVICES.map((source) => source.id);
  for (const moment of await stageMoments()) {
    const ids = named(moment);
    assert.deepEqual(ids.filter((id) => BUILT_WALL.tiers[id] !== "offered"), [], `${moment.tab}: named a service the catalog does not offer`);
    assert.deepEqual(ids.filter((id) => !marks.includes(id)), [], `${moment.tab}: named a service with no mark to wake`);
  }
});

test("the stage rotates six cards in order, each with its own key and tab, and none is an early card", async () => {
  const cards = await stageMoments();
  assert.deepEqual(cards.map((moment) => moment.tab), ["Friends", "Play", "Money", "Memory", "Your year", "Work"]);
  assert.equal(new Set(cards.map((moment) => moment.key)).size, cards.length);
  assert.deepEqual(cards.filter((moment) => moment.early), []);
  assert.deepEqual(EARLY_MOMENTS.filter((moment) => !moment.early), []);
  // Early cards need not be offered: no mark wakes for them, and this file does not hold them to the rule above.
  assert.deepEqual(cards.map((moment) => moment.key).filter((key) => EARLY_MOMENTS.some((early) => early.key === key)), []);
});

test("early cards join the rotation only when asked, after the six and in the order sleep then code, and a typo is an error", async () => {
  const cards = await stageMoments();
  const keys = (flag: string | undefined) => momentsWithEarly(flag, cards).map((moment) => moment.key);
  const six = ["friends", "play", "money", "memory", "year", "work"];
  assert.deepEqual(momentsWithEarly(undefined, cards), cards);
  assert.deepEqual(momentsWithEarly("", cards), cards);
  assert.deepEqual(keys("sleep"), [...six, "sleep"]);
  assert.deepEqual(keys("work"), [...six, "early-work"]);
  assert.deepEqual(keys("work, sleep"), [...six, "sleep", "early-work"]);
  assert.deepEqual(keys("sleep,work"), [...six, "sleep", "early-work"]);
  assert.equal(momentsWithEarly("work, sleep", cards)[0]?.key, "friends");
  assert.throws(() => momentsWithEarly("slep", cards), /no early card named slep/);
});

test("an early card says it is in development in its foot line, and nothing else in the page names an early card", () => {
  const page = readFileSync(join(HERE, "page.tsx"), "utf8");
  // There is no "Early" tag beside the asker any more: the foot line carries the words, from the one place they are written.
  assert.equal(page.includes("site-early"), false);
  assert.match(page, /moment\.early \? <> · <span className="site-from__status">\{IN_DEVELOPMENT\}<\/span><\/> : null/);
  assert.equal(IN_DEVELOPMENT, "in development");
  // The page reads the flag once and takes its cards from momentsWithEarly; it names no early card itself.
  assert.deepEqual(page.match(/EARLY_MOMENTS|SITE_EARLY_CARDS/g), ["SITE_EARLY_CARDS", "SITE_EARLY_CARDS"]);
  // The words "in development" are written once: the page, the live catalog and the stylesheet take them from IN_DEVELOPMENT.
  assert.deepEqual(page.match(/in development/g), null);
  assert.deepEqual(readFileSync(join(HERE, "live-catalog.tsx"), "utf8").match(/, in development/g), null);
});

test("every kind of data the opening sentence names is held by a service offered today", () => {
  for (const kind of OPENING_KINDS) {
    assert.deepEqual(kind.services.filter((id) => !shown.includes(id)), [], `"${kind.words}" names a service the wall does not have`);
    assert.ok(kind.services.some((id) => BUILT_WALL.tiers[id] === "offered"), `the opening sentence promises "${kind.words}", and no service that holds it is offered today`);
  }
});

test("every kind of thing the wall's sentence names is held by a service offered today", () => {
  for (const kind of WALL_KINDS) {
    assert.deepEqual(kind.services.filter((id) => !shown.includes(id)), [], `"${kind.words}" names a service the wall does not have`);
    assert.ok(kind.services.some((id) => BUILT_WALL.tiers[id] === "offered"), `the wall's sentence promises "${kind.words}", and no service that holds it is offered today`);
  }
  // The page writes the sentence from the list, so the words it promises are the ones checked here.
  assert.match(readFileSync(join(HERE, "page.tsx"), "utf8"), /every \{listOf\(WALL_KINDS\.map\(\(kind\) => kind\.words\)\)\}, kept current/);
  assert.deepEqual(WALL_KINDS.map((kind) => kind.words), ["email", "message", "order", "game", "chat"]);
});
