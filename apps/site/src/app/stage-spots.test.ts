// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The marks around the opening's card on a laptop. The places are percentages of the stage, but a mark is a fixed number of pixels, so whether
// two marks touch is a question in pixels: stage-geometry.ts turns a place into the box the page draws, from the numbers the stylesheet uses
// (checked here against site-tokens.css and site.css, so this cannot pass while the page draws something else).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { STAGE_SERVICES } from "./built-catalog.tsx";
import { servicesOf } from "./life.ts";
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
import { markOrder, PHONE_MARKS, PLACES, SPOTS, type Spot, spotsFor } from "./stage-spots.ts";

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

test("no two spots are the same place, for any number of marks", () => {
  for (let count = 0; count <= PLACES; count += 1) assert.equal(new Set(spotsFor(count).map(at)).size, count);
});

test("the painting has thirty places: fifteen in the left field and fifteen in the right, in three sizes", () => {
  assert.equal(PLACES, 30);
  assert.equal(SPOTS.filter((spot) => spot.x < 50).length, 15);
  assert.equal(SPOTS.filter((spot) => spot.x > 50).length, 15);
  assert.deepEqual([...new Set(SPOTS.map((spot) => spot.size))].sort(), [0, 1, 2]);
});

test("a number of marks takes the first places in order, and more marks than places fill the places and no more", () => {
  assert.equal(spotsFor(0).length, 0);
  assert.deepEqual(spotsFor(3), SPOTS.slice(0, 3));
  for (const count of [PLACES, PLACES + 1, 55]) {
    const chosen = spotsFor(count);
    assert.equal(chosen.length, PLACES);
    assert.equal(new Set(chosen.map(at)).size, PLACES);
  }
});

// ------------------------------------------------------------------------------------------ the numbers are the page's

test("the sizes, the lit size, the drift, the edge, the spread and the card the boxes are made from are the ones the stylesheet draws with", () => {
  assert.deepEqual([px(tokenValues("--site-tile-0")[0]), px(tokenValues("--site-tile-1")[0]), px(tokenValues("--site-tile-2")[0])], [TILE_PX[0], TILE_PX[1], TILE_PX[2]]);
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
  assert.match(CSS, /\.site-tile\[data-size="0"\] \{ width: var\(--site-tile-0\); height: var\(--site-tile-0\); \}/);
  assert.match(CSS, /\.site-tile\[data-size="1"\] \{ width: var\(--site-tile-1\); height: var\(--site-tile-1\); \}/);
  assert.match(CSS, /\.site-tile\[data-size="2"\] \{ width: var\(--site-tile-2\); height: var\(--site-tile-2\); \}/);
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

/**
 * Every box problem for the marks of a page at one stage: marks that touch at rest; a mark a card lights (drawn larger) touching another mark, lit or
 * at rest; any mark on the card; a mark off the stage. `cards` holds the services each card draws on: a card lights only its own marks, so
 * those are the only ones checked lit.
 */
function problems(marks: readonly string[], cards: readonly (readonly string[])[], stage: Stage): string[] {
  const spots: readonly Spot[] = spotsFor(marks.length);
  const rest = spots.map((spot) => markBox(spot, stage, false));
  const lit = spots.map((spot) => markBox(spot, stage, true));
  const card = cardBox(stage);
  const found: string[] = [];
  const meet = (what: string, a: Box | undefined, b: Box | undefined, i: number, j: number) => {
    if (a && b && boxesMeet(a, b, MARK_GAP)) found.push(`${marks[i]} and ${marks[j]} meet ${what}`);
  };
  spots.forEach((_, i) => {
    for (let j = i + 1; j < spots.length; j += 1) meet("at rest", rest[i], rest[j], i, j);
    if (boxesMeet(rest[i] ?? card, card, CARD_GAP)) found.push(`${marks[i]} meets the card`);
    const box = lit[i];
    if (box && !insideStage({ bottom: box.bottom - BLEED, left: box.left + BLEED, right: box.right - BLEED, top: box.top + BLEED }, stage)) found.push(`${marks[i]} leaves the stage`);
  });
  for (const drawn of cards) {
    const awake = marks.flatMap((id, i) => (drawn.includes(id) ? [i] : []));
    for (const i of awake) {
      if (boxesMeet(lit[i] ?? card, card, CARD_GAP)) found.push(`${marks[i]} meets the card when lit`);
      spots.forEach((_, j) => {
        if (j === i) return;
        meet(awake.includes(j) ? "lit" : "lit and resting", lit[i], awake.includes(j) ? lit[j] : rest[j], i, j);
      });
    }
  }
  return found.map((line) => `${Math.round(stage.width)}x${Math.round(stage.height)} (window ${stage.viewport}): ${line}`);
}

/** The marks the page draws (the first `count` of the thirty), at every laptop size, with every card lighting its own marks. */
const noTouching = async (count: number): Promise<void> => {
  const marks = STAGE_SERVICES.slice(0, count).map((source) => source.id);
  const cards = (await stageMoments()).map(servicesOf);
  assert.equal(marks.length, Math.min(count, PLACES));
  const found = STAGES.flatMap((stage) => problems(marks, cards, stage));
  assert.deepEqual([...new Set(found.map((line) => line.replace(/^[^:]*: /, "")))].slice(0, 8), [], `${count} marks: ${found.length} problems, e.g. ${found.slice(0, 3).join("; ")}`);
};

test("the thirty marks: no two touch, at rest or lit by a card, none meets the card, none leaves the stage, at every laptop size", () => noTouching(30));

test("fewer marks (a catalog that shows fewer services) take the first places and touch nothing either", async () => {
  for (const count of [1, 9, 15, 29]) await noTouching(count);
});

test("the check finds what it is for: marks too close, a mark on the card, a mark off the stage, and marks that clear each other only until they are lit", () => {
  const stage = stageAt(1440, 900);
  const boxes = (spots: readonly Spot[], lit: boolean) => spots.map((spot) => markBox(spot, stage, lit));
  const below = (pixels: number): Spot[] => [{ size: 2, x: 10, y: 50 }, { size: 2, x: 10, y: 50 + (pixels / stage.height) * 100 }];
  // Too close at rest.
  assert.equal(boxesMeet(...(boxes(below(60), false) as [Box, Box]), MARK_GAP), true);
  // 85px apart, one above the other: clear at rest (68px tall, and the drift reaches 9 above), but a lit mark is 79px and the drift is more.
  assert.equal(boxesMeet(...(boxes(below(85), false) as [Box, Box]), MARK_GAP), false);
  assert.equal(boxesMeet(...(boxes(below(85), true) as [Box, Box]), MARK_GAP), true);
  assert.equal(boxesMeet(...(boxes(below(110), true) as [Box, Box]), MARK_GAP), false);
  // On the card, and off the stage.
  assert.equal(boxesMeet(markBox({ size: 2, x: 50, y: 50 }, stage, false), cardBox(stage), CARD_GAP), true);
  assert.equal(insideStage(markBox({ size: 2, x: 0, y: 0 }, stage, true), stage), false);
});

// ------------------------------------------------------------------------------------------ the marks a card draws on have places

test("every service any card draws on has a mark among the thirty, so whichever card shows, each of its services has its place", async () => {
  const cards = (await stageMoments()).map(servicesOf);
  const marks = STAGE_SERVICES.map((source) => source.id);
  assert.equal(marks.length, PLACES);
  assert.deepEqual(cards.flat().filter((id) => !marks.includes(id)), []);
});

test("on a phone the first fifteen marks include every service any card draws on, so whichever card shows, its marks are on the screen", async () => {
  const cards = (await stageMoments()).map(servicesOf);
  const drawnOn = new Set(cards.flat());
  assert.ok(drawnOn.size <= PHONE_MARKS, `the cards draw on ${drawnOn.size} services and a phone shows ${PHONE_MARKS}`);
  const shown = markOrder(STAGE_SERVICES, cards).slice(0, PHONE_MARKS).map((source) => source.id);
  assert.deepEqual([...drawnOn].filter((id) => !shown.includes(id)), []);
  assert.equal(PHONE_MARKS, 15);
});

test("markOrder puts the services cards draw on first, keeps each group's own order, and loses none", () => {
  const marks = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
  assert.deepEqual(markOrder(marks, [["d", "b"], ["e"]]).map((mark) => mark.id), ["b", "d", "e", "a", "c"]);
  assert.deepEqual(markOrder(marks, []).map((mark) => mark.id), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(markOrder(marks, [["zzz"]]).map((mark) => mark.id), ["a", "b", "c", "d", "e"]);
});
