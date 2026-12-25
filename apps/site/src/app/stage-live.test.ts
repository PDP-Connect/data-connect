// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the stage does when the browser learns of a newer catalog: hide the cards that draw on a service the catalog no longer lists at all, and
// that service's mark, by the same rule the build used; never add a card or a mark. A service that moves between "offered" and "in development"
// stays on the wall, so its card and mark stay.

import assert from "node:assert/strict";
import test from "node:test";
import { stageServices } from "./built-catalog.tsx";
import { type Catalog, wallState } from "./catalog.ts";
import { LIFE_AREAS, momentsOnWall, SAME_SERVICE, servicesOf } from "./life.ts";
import { catalogShowing } from "./made-up-catalogs.ts";
import { stageMoments } from "./moments.ts";
import { cardShowing, cardsOnWall, inDevelopment, servicesIn, stageNow, tabColumns } from "./stage-live.ts";

const tiersOf = (catalog: Catalog) => wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers;

/** The services the six cards draw on, and the part of them the app offers today (the rest are in development): a catalog is made from the two lists. */
const CARDS_DRAW_ON = ["google_calendar", "whatsapp", "venmo", "netflix_export", "oura", "doordash", "ynab", "amazon", "chatgpt", "gmail", "strava", "github", "spotify", "claude_code"];
const OFFERED_OF_THEM = ["whatsapp", "ynab", "amazon", "chatgpt", "gmail", "strava"];
const listing = (without: readonly string[] = [], moved: readonly string[] = []) =>
  catalogShowing(
    OFFERED_OF_THEM.filter((id) => !without.includes(id) && !moved.includes(id)),
    [...CARDS_DRAW_ON.filter((id) => !OFFERED_OF_THEM.includes(id) && !without.includes(id)), ...moved.filter((id) => !without.includes(id))],
  );
const newerListing = (without: readonly string[] = [], moved: readonly string[] = []): ReadonlySet<string> => servicesIn(wallState(listing(without, moved), LIFE_AREAS, SAME_SERVICE)).onWall;

/** The page built with the listing: its cards' services, and the marks on its stage. */
async function builtWith(catalog: Catalog) {
  const tiers = tiersOf(catalog);
  const marks = stageServices(LIFE_AREAS, tiers).map((source) => source.id);
  const cards = momentsOnWall(await stageMoments(), new Set(Object.keys(tiers)));
  return { cards, drawnFrom: cards.map(servicesOf), marks };
}

test("a newer catalog that drops Amazon altogether hides the card that draws on Amazon and Amazon's mark, and nothing else", async () => {
  const built = await builtWith(listing());
  assert.deepEqual(built.cards.map((card) => card.tab), ["Friends", "Health", "Money", "Memory", "Your year", "Work"]);
  const now = stageNow(built.drawnFrom, built.marks, newerListing(["amazon"]));
  assert.deepEqual(now.cards.map((index) => built.cards[index]?.tab), ["Friends", "Health", "Memory", "Your year", "Work"]);
  assert.deepEqual(now.gone, ["amazon"]);
});

test("a newer catalog that lists a service as in development keeps its card and its mark: development is on the wall too", async () => {
  const built = await builtWith(listing());
  const all = built.cards.map((_, index) => index);
  // Offered in the build, in development in the newer catalog (a few, then all of them): nothing goes.
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, newerListing([], ["ynab", "amazon", "gmail"])), { cards: all, gone: [] });
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, newerListing([], OFFERED_OF_THEM)), { cards: all, gone: [] });
});

test("a newer catalog that drops nothing hides nothing, and one that adds a service changes nothing", async () => {
  const built = await builtWith(listing());
  const all = built.cards.map((_, index) => index);
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, newerListing()), { cards: all, gone: [] });
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, new Set([...newerListing(), "slack", "steam"])), { cards: all, gone: [] });
  // With no newer catalog the page stands as built.
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, null), { cards: all, gone: [] });
});

test("a newer catalog never adds a card the build left out", async () => {
  const catalog = listing(["oura"]);
  const built = await builtWith(catalog);
  assert.deepEqual(built.cards.map((card) => card.tab), ["Friends", "Money", "Memory", "Your year", "Work"]);
  // Oura arrives in the newer catalog: the stage has no Health card to show.
  const now = stageNow(built.drawnFrom, built.marks, newerListing());
  assert.deepEqual(now, { cards: [0, 1, 2, 3, 4], gone: [] });
});

test("the browser applies the build's own rule: the cards it keeps are the ones the build would show for the newer catalog", async () => {
  const built = await builtWith(listing());
  for (const drop of CARDS_DRAW_ON) {
    const now = stageNow(built.drawnFrom, built.marks, newerListing([drop]));
    const rebuilt = momentsOnWall(await stageMoments(), new Set(Object.keys(tiersOf(listing([drop])))));
    assert.deepEqual(now.cards.map((index) => built.cards[index]?.key), rebuilt.map((card) => card.key), `without ${drop}`);
    assert.ok(now.gone.includes(drop) === built.marks.includes(drop), `without ${drop}: its mark goes exactly when it had one`);
  }
});

test("a catalog's services: every one on the wall, those offered, and of those the ones a person signs in to and the ones that work from a file", () => {
  const services = servicesIn({ files: ["b"], tiers: { a: "offered", b: "offered", c: "development" } });
  assert.deepEqual([[...services.onWall], [...services.offered], [...services.signIn], [...services.files]], [["a", "b", "c"], ["a", "b"], ["a"], ["b"]]);
});

test("a service is in development by the newer catalog when there is one, else as it was built", () => {
  const live = servicesIn({ files: [], tiers: { a: "offered", b: "development" } });
  for (const offered of [true, false]) {
    assert.equal(inDevelopment({ id: "a", offered }, null), !offered);
    assert.equal(inDevelopment({ id: "a", offered }, live), false);
    assert.equal(inDevelopment({ id: "b", offered }, live), true);
  }
});

test("few cards left: two, one, or none", () => {
  const drawnFrom = [["a"], ["b"], ["c"]];
  assert.deepEqual(cardsOnWall(drawnFrom, new Set(["a", "c"])), [0, 2]);
  assert.deepEqual(cardsOnWall(drawnFrom, new Set(["b"])), [1]);
  assert.deepEqual(cardsOnWall(drawnFrom, new Set()), []);
  // A card needs all its services.
  assert.deepEqual(cardsOnWall([["a", "b"]], new Set(["a"])), []);
});

test("when the card showing goes, the first card left shows; otherwise the same one", () => {
  assert.equal(cardShowing([0, 2, 3], 2), 2);
  assert.equal(cardShowing([0, 2, 3], 1), 0);
  assert.equal(cardShowing([2, 3], 0), 2);
  assert.equal(cardShowing([], 1), 0);
});

test("on a phone the tabs wrap into the most even rows of at most three: 2 and 3 in one row, 4 as two and two, 5 as three and two, 6 as three and three", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(tabColumns), [1, 2, 3, 2, 3, 3]);
  for (let count = 1; count <= 6; count += 1) {
    const columns = tabColumns(count);
    assert.ok(columns >= 1 && columns <= 3, `${count} tabs: ${columns} columns`);
    // No row is more than one tab shorter than another.
    const rows = Math.ceil(count / columns);
    assert.ok(rows * columns - count < columns, `${count} tabs in ${rows} rows of ${columns} leave a row empty`);
  }
});
