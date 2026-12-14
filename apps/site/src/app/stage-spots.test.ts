// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The marks around the opening's card on a laptop. The places are percentages of the stage, but a mark is a fixed number of pixels, so whether
// two marks touch is a question in pixels: stage-geometry.ts turns a place into the box the page draws, from the numbers the stylesheet uses
// (checked here against site-tokens.css and site.css, so this cannot pass while the page draws something else).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { stageServices } from "./built-catalog.tsx";
import { wallState } from "./catalog.ts";
import { LIFE_AREAS, momentsOffered, SAME_SERVICE, servicesOf } from "./life.ts";
import { catalogOffering, NINE } from "./made-up-catalogs.ts";
import { stageMoments } from "./moments.ts";
import {
  AWAKE_SCALE,
  type Box,
  boxesMeet,
  CARD_MAX_PX,
  cardBox,
  DRIFT_PX,
  EDGE_PERCENT,
  insideStage,
  markBox,
  SCROLLBAR_PX,
  type Stage,
  STAGE_HEIGHT_PX,
  STAGE_MAX_PX,
  stageAt,
  TILE_PX,
  cardShareAt,
  spreadAt,
} from "./stage-geometry.ts";
import { fewSpots, markOrder, PLACES, type Spot, spotsFor } from "./stage-spots.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const TOKENS = readFileSync(join(HERE, "../styles/site-tokens.css"), "utf8");
const CSS = readFileSync(join(HERE, "../styles/site.css"), "utf8");

/** Two marks closer than this (px) count as touching; and a mark closer than this to the card. */
const MARK_GAP = 4;
const CARD_GAP = 12;
/** The painted panel reaches 24px past the stage on every side; a mark may overhang the stage by less than that. */
const BLEED = 16;

const at = (spot: { x: number; y: number }): string => `${spot.x},${spot.y}`;

/** Every value a token is given in site-tokens.css, in file order (the root's first, then a wider screen's). */
const tokenValues = (name: string): string[] => [...TOKENS.matchAll(new RegExp(`${name}:\\s*([^;]+);`, "g"))].map((match) => (match[1] ?? "").trim());
const px = (value: string | undefined): number => (value?.endsWith("rem") ? Number.parseFloat(value) * 16 : Number.parseFloat(value ?? "NaN"));

test("no two spots are the same place, in the open layout for any number of marks", () => {
  for (let count = 0; count <= PLACES; count += 1) assert.equal(new Set(fewSpots(count).map(at)).size, count);
});

test("the open layout puts at most one more mark on one side than the other, for every number of marks up to the places", () => {
  for (let count = 1; count <= PLACES; count += 1) {
    const chosen = spotsFor(count);
    assert.equal(chosen.length, count);
    const left = chosen.filter((spot) => spot.x < 50).length;
    assert.ok(Math.abs(left - (count - left)) <= 1, `${count} marks: ${left} left, ${count - left} right`);
  }
});

test("in the open layout a thread to the card cannot pass through another mark", () => {
  // A thread leaves a mark level and runs toward the card. It is clear of every other mark when, on each side, a mark
  // nearer the card is also farther from the middle height than any mark behind it: the arc opens toward the card.
  for (let count = 1; count <= PLACES; count += 1) {
    for (const side of [fewSpots(count).filter((spot) => spot.x < 50), fewSpots(count).filter((spot) => spot.x > 50)]) {
      for (const from of side) {
        for (const other of side) {
          const nearerCard = Math.abs(other.x - 50) < Math.abs(from.x - 50);
          if (other === from || !nearerCard) continue;
          assert.ok(Math.abs(other.y - 50) > Math.abs(from.y - 50), `${count} marks: the thread from ${at(from)} passes ${at(other)}`);
        }
      }
    }
  }
});

test("more marks than places fill the places and no more: nothing wraps onto an earlier place", () => {
  assert.equal(spotsFor(0).length, 0);
  for (const count of [PLACES, PLACES + 1, 20, 30, 55]) {
    const chosen = spotsFor(count);
    assert.equal(chosen.length, PLACES);
    assert.equal(new Set(chosen.map(at)).size, PLACES);
  }
});

// ------------------------------------------------------------------------------------------ the numbers are the page's

test("the sizes, the lit size, the drift, the edge, the spread and the card the boxes are made from are the ones the stylesheet draws with", () => {
  assert.deepEqual([px(tokenValues("--site-tile-0")[0]), px(tokenValues("--site-tile-few-1")[0]), px(tokenValues("--site-tile-few-2")[0])], [...TILE_PX]);
  assert.equal(Number.parseFloat(tokenValues("--site-tile-awake")[0] ?? ""), AWAKE_SCALE);
  assert.equal(px(tokenValues("--site-drift")[0]), -DRIFT_PX);
  assert.equal(Number.parseFloat(tokenValues("--site-tile-edge")[0] ?? ""), EDGE_PERCENT);
  assert.deepEqual(tokenValues("--site-tile-spread").map(Number), [spreadAt(1100), spreadAt(1280)]);
  assert.equal(px(tokenValues("--site-stage-card")[0]), CARD_MAX_PX);
  assert.deepEqual(tokenValues("--site-stage-card-share").map((value) => Number.parseFloat(value) / 100), [cardShareAt(1100), cardShareAt(1280)]);
  const [least, between, most] = /clamp\(([\d.]+)rem, 100svh - ([\d.]+)rem, ([\d.]+)rem\)/.exec(tokenValues("--site-stage-height")[0] ?? "")?.slice(1).map((value) => Number(value) * 16) ?? [];
  assert.deepEqual({ least, most, viewportLess: between }, STAGE_HEIGHT_PX);
  // The widest stage: the widest page, less its gutters and the painted panel's padding.
  assert.equal(px(tokenValues("--site-width-wide")[0]) - 2 * 32 - 2 * 24, STAGE_MAX_PX);
});

test("the stylesheet places a mark by the formula the boxes use, and draws a lit mark at the lit size", () => {
  assert.match(CSS, /top: calc\(var\(--y\) \* 1%\);/);
  assert.match(CSS, /left: clamp\(var\(--site-tile-edge\), calc\(50% \+ \(var\(--x\) - 50\) \* var\(--site-tile-spread\) \* 1%\), calc\(var\(--site-full\) - var\(--site-tile-edge\)\)\);/);
  assert.match(CSS, /translate: -50% -50%;/);
  assert.match(CSS, /\.site-tile\[data-awake="true"\] \.site-tile__body \{\s*opacity: 1;\s*scale: var\(--site-tile-awake\);/);
  assert.match(CSS, /\.site-stage__tiles\[data-density="few"\] \.site-tile\[data-size="1"\] \{ width: var\(--site-tile-few-1\); height: var\(--site-tile-few-1\); \}/);
  assert.match(CSS, /\.site-stage__tiles\[data-density="few"\] \.site-tile\[data-size="2"\] \{ width: var\(--site-tile-few-2\); height: var\(--site-tile-few-2\); \}/);
  assert.match(CSS, /@keyframes site-drift \{\s*to \{ translate: 0 var\(--site-drift\); \}/);
  // The stage's padding above and below its card, and the card's own width.
  assert.match(CSS, /\.site-stage__field \{[^}]*padding-block: var\(--scale-24\);/);
  assert.match(CSS, /\.site-stage__card \{\s*width: min\(var\(--site-stage-card\), var\(--site-stage-card-share\)\);/);
});

// ------------------------------------------------------------------------------------------ no two marks touch

/** The laptop stage at the windows the page is seen in: 1100px and wider, short and tall, with and without a scrollbar of its own. */
const STAGES: readonly Stage[] = [1100, 1140, 1180, 1220, 1259, 1260, 1280, 1281, 1320, 1360, 1400, 1440, 1500, 1920, 2560].flatMap((viewport) =>
  [600, 700, 800, 900, 1080, 1440].flatMap((height) => [0, SCROLLBAR_PX].map((scrollbar) => stageAt(viewport, height, scrollbar))),
);

/** What the page does with a catalog: the marks it draws, in order, and the services each card it shows draws on. */
async function pageWith(offered: readonly string[]): Promise<{ marks: string[]; cards: string[][] }> {
  const catalog = catalogOffering(offered);
  const services = stageServices(LIFE_AREAS, wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers);
  const cards = momentsOffered(await stageMoments(), services).map(servicesOf);
  return { cards: cards.map((card) => [...card]), marks: markOrder(services, cards).slice(0, spotsFor(services.length).length).map((service) => service.id) };
}

/** Every box problem for the marks of a page at one stage: touching marks (at rest, lit, or one of each), a mark on the card, a mark off the stage. */
function problems(marks: readonly string[], stage: Stage): string[] {
  const spots: readonly Spot[] = spotsFor(marks.length);
  const rest = spots.map((spot) => markBox(spot, stage, false));
  const lit = spots.map((spot) => markBox(spot, stage, true));
  const card = cardBox(stage);
  const found: string[] = [];
  spots.forEach((spot, i) => {
    if (boxesMeet(lit[i] ?? card, card, CARD_GAP)) found.push(`${marks[i]} meets the card`);
    const box = lit[i];
    if (box && !insideStage({ bottom: box.bottom - BLEED, left: box.left + BLEED, right: box.right - BLEED, top: box.top + BLEED }, stage)) found.push(`${marks[i]} leaves the stage`);
    spots.forEach((_, j) => {
      if (j <= i) return;
      for (const [what, a, b] of [["at rest", rest[i], rest[j]], ["lit", lit[i], lit[j]], ["lit and resting", lit[i], rest[j]], ["resting and lit", rest[i], lit[j]]] as const) {
        if (a && b && boxesMeet(a, b, MARK_GAP)) found.push(`${marks[i]} and ${marks[j]} meet ${what}`);
      }
    });
  });
  return found.map((line) => `${Math.round(stage.width)}x${Math.round(stage.height)} (window ${stage.viewport}): ${line}`);
}

/** n services offered, as a catalog would: the nine the cards draw on come first for 9 or more, and the rest are the earliest on the wall. */
const offeredCount = (count: number): string[] => {
  const wall = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));
  if (count <= NINE.length) return NINE.slice(0, count);
  return [...NINE, ...wall.filter((id) => !NINE.includes(id)).slice(0, count - NINE.length)];
};

const noTouching = async (count: number): Promise<void> => {
  const { marks } = await pageWith(offeredCount(count));
  assert.ok(marks.length === Math.min(count, PLACES), `${count} offered: ${marks.length} marks`);
  const found = STAGES.flatMap((stage) => problems(marks, stage));
  assert.deepEqual(found.slice(0, 5), [], `${count} offered: ${found.length} problems`);
};

test("one service offered: its mark touches nothing and stays on the stage, at every laptop size", () => noTouching(1));
test("twelve services offered (the catalog as committed): no two marks touch, lit or at rest, at every laptop size", () => noTouching(12));
test("twenty services offered: no two marks touch, lit or at rest, at every laptop size", () => noTouching(20));

test("for every number of services from 1 to 30 no two marks touch, none meets the card, none leaves the stage", async () => {
  for (let count = 1; count <= 30; count += 1) await noTouching(count);
});

test("the check finds what it is for: marks too close, a mark on the card, a mark off the stage, and marks that clear each other only until they are lit", () => {
  const stage = stageAt(1440, 900);
  const boxes = (spots: readonly Spot[], lit: boolean) => spots.map((spot) => markBox(spot, stage, lit));
  const below = (pixels: number): Spot[] => [{ size: 2, x: 10, y: 50 }, { size: 2, x: 10, y: 50 + (pixels / stage.height) * 100 }];
  // Too close at rest.
  assert.equal(boxesMeet(...(boxes(below(60), false) as [Box, Box]), MARK_GAP), true);
  // 100px apart, one above the other: clear at rest (84px tall, and the drift reaches 9 above), but 97px of lit mark and the drift is more.
  assert.equal(boxesMeet(...(boxes(below(100), false) as [Box, Box]), MARK_GAP), false);
  assert.equal(boxesMeet(...(boxes(below(100), true) as [Box, Box]), MARK_GAP), true);
  assert.equal(boxesMeet(...(boxes(below(130), true) as [Box, Box]), MARK_GAP), false);
  // On the card, and off the stage.
  assert.equal(boxesMeet(markBox({ size: 2, x: 50, y: 50 }, stage, false), cardBox(stage), CARD_GAP), true);
  assert.equal(insideStage(markBox({ size: 2, x: 0, y: 50 }, stage, true), stage), false);
});

// ------------------------------------------------------------------------------------------ the marks a card draws on have places

test("the places are enough for every service any card draws on, so whichever card shows, each of its services has its place", async () => {
  const cards = (await stageMoments()).map(servicesOf);
  const drawnOn = new Set(cards.flat());
  assert.ok(PLACES >= Math.max(...cards.map((card) => card.length)), "the places are fewer than the largest card's services");
  assert.ok(PLACES >= drawnOn.size, `the cards together draw on ${drawnOn.size} services and the stage has ${PLACES} places: add places, or fewer cards`);
});

test("with more services offered than places, every service a shown card draws on has a place, for every card and every number offered", async () => {
  for (let count = 1; count <= 30; count += 1) {
    const { marks, cards } = await pageWith(offeredCount(count));
    for (const card of cards) assert.deepEqual(card.filter((id) => !marks.includes(id)), [], `${count} offered: a card draws on a service with no mark`);
  }
  // Twenty offered, the cards' services last on the wall: the places still go to them first.
  const wall = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));
  const others = wall.filter((id) => !NINE.includes(id)).slice(0, 11);
  const { marks } = await pageWith([...others, ...NINE]);
  assert.equal(marks.length, PLACES);
  assert.deepEqual(NINE.filter((id) => !marks.includes(id)), []);
});

test("markOrder puts the services cards draw on first, keeps each group's own order, and loses none", () => {
  const marks = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
  assert.deepEqual(markOrder(marks, [["d", "b"], ["e"]]).map((mark) => mark.id), ["b", "d", "e", "a", "c"]);
  assert.deepEqual(markOrder(marks, []).map((mark) => mark.id), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(markOrder(marks, [["zzz"]]).map((mark) => mark.id), ["a", "b", "c", "d", "e"]);
});

test("the nine services the cards draw on keep their order, so the nine marks keep the places the open layout gives nine", async () => {
  const { marks } = await pageWith(NINE);
  const services = stageServices(LIFE_AREAS, wallState(catalogOffering(NINE), LIFE_AREAS, SAME_SERVICE).tiers).map((service) => service.id);
  assert.deepEqual(marks, services);
  assert.equal(spotsFor(9).length, 9);
});
