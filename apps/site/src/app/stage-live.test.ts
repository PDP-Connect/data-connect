// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the stage does when the browser learns of a newer catalog: hide the cards that draw on a service it no longer offers, and that
// service's mark, by the same rule the build used; never add a card or a mark.

import assert from "node:assert/strict";
import test from "node:test";
import { stageServices } from "./built-catalog.tsx";
import { type Catalog, wallState } from "./catalog.ts";
import { LIFE_AREAS, momentsOffered, SAME_SERVICE, servicesOf } from "./life.ts";
import { catalogOffering, NINE } from "./made-up-catalogs.ts";
import { stageMoments } from "./moments.ts";
import { cardShowing, offeredCards, offeredIds, stageNow, tabColumns } from "./stage-live.ts";

const tiersOf = (catalog: Catalog) => wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers;

/** The page built with the nine: its cards' services, and the marks on its stage. */
async function builtWithNine() {
  const offered = stageServices(LIFE_AREAS, tiersOf(catalogOffering(NINE)));
  const cards = momentsOffered(await stageMoments(), offered);
  return { cards, drawnFrom: cards.map(servicesOf), marks: offered.map((source) => source.id) };
}

const newerOffering = (keys: readonly string[]): ReadonlySet<string> => new Set(offeredIds(tiersOf(catalogOffering(keys, "2027-01-01T00:00:00.000Z"))));

test("a newer catalog that drops Steam hides the cards that draw on Steam and Steam's mark, and nothing else", async () => {
  const built = await builtWithNine();
  const now = stageNow(built.drawnFrom, built.marks, newerOffering(NINE.filter((key) => key !== "steam")));
  assert.deepEqual(now.cards.map((index) => built.cards[index]?.tab), ["Friends", "Money", "Memory", "Your year", "Work"]);
  assert.deepEqual(now.gone, ["steam"]);
});

test("a newer catalog that drops nothing hides nothing, and one that adds a service changes nothing", async () => {
  const built = await builtWithNine();
  const all = built.cards.map((_, index) => index);
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, newerOffering(NINE)), { cards: all, gone: [] });
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, newerOffering([...NINE, "oura", "doordash", "claude_code", "github"])), { cards: all, gone: [] });
  // With no newer catalog the page stands as built.
  assert.deepEqual(stageNow(built.drawnFrom, built.marks, null), { cards: all, gone: [] });
});

test("a newer catalog never adds a card the build left out", async () => {
  const offered = stageServices(LIFE_AREAS, tiersOf(catalogOffering(NINE.filter((key) => key !== "steam"))));
  const cards = momentsOffered(await stageMoments(), offered);
  assert.deepEqual(cards.map((card) => card.tab), ["Friends", "Money", "Memory", "Your year", "Work"]);
  // Steam arrives in the newer catalog: the stage has no Play card to show, and no Steam mark to unhide.
  const now = stageNow(cards.map(servicesOf), offered.map((source) => source.id), newerOffering(NINE));
  assert.deepEqual(now, { cards: [0, 1, 2, 3, 4], gone: [] });
});

test("the browser applies the build's own rule: the cards it keeps are the ones the build would show for the newer catalog", async () => {
  const built = await builtWithNine();
  for (const drop of NINE) {
    const keys = NINE.filter((key) => key !== drop);
    const now = stageNow(built.drawnFrom, built.marks, newerOffering(keys));
    const rebuilt = momentsOffered(await stageMoments(), stageServices(LIFE_AREAS, tiersOf(catalogOffering(keys))));
    assert.deepEqual(now.cards.map((index) => built.cards[index]?.key), rebuilt.map((card) => card.key), `without ${drop}`);
    assert.deepEqual(now.gone, [drop]);
  }
});

test("few cards left: two, one, or none", () => {
  const drawnFrom = [["a"], ["b"], ["c"]];
  assert.deepEqual(offeredCards(drawnFrom, new Set(["a", "c"])), [0, 2]);
  assert.deepEqual(offeredCards(drawnFrom, new Set(["b"])), [1]);
  assert.deepEqual(offeredCards(drawnFrom, new Set()), []);
  // A card needs all its services.
  assert.deepEqual(offeredCards([["a", "b"]], new Set(["a"])), []);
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
