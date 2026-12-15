// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the laptop stage (1100px and wider) draws, in pixels: where a mark's box falls for a place, how big the stage and its card are. The
// numbers are the ones the stylesheet uses (site-tokens.css, site.css); stage-spots.test.ts reads those files and fails when a number here is
// not the one the page draws with, so a test of the places cannot pass while the page overlaps. Plain data and pure functions: no browser.

import type { Spot } from "./stage-spots.ts";

/** A mark's side in px by its size (0 small, 1 middle, 2 large): `--site-tile-0`, `--site-tile-1`, `--site-tile-2`. */
export const TILE_PX: Readonly<Record<Spot["size"], number>> = { 0: 40, 1: 52, 2: 68 };

/** A mark the card draws on is drawn this much larger (`--site-tile-awake`, the `scale` on its body). */
export const AWAKE_SCALE = 1.16;

/** A resting mark drifts up and down by at most this many px (`--site-drift`); a lit mark stops where it is. */
export const DRIFT_PX = 9;

/** A mark's middle never comes nearer the stage's side than this share of the stage (`--site-tile-edge`). */
export const EDGE_PERCENT = 3.5;

/** How far the places spread from the middle: a narrower stage (below 1280) a little more (`--site-tile-spread`). */
export const spreadAt = (viewport: number): number => (viewport >= 1280 ? 1.04 : 1.07);

/** The card's own width: the least of its limit (`--site-stage-card`, 33rem) and a share of the stage (`--site-stage-card-share`). */
export const CARD_MAX_PX = 528;
export const cardShareAt = (viewport: number): number => (viewport >= 1280 ? 0.42 : 0.4);

/**
 * The stage's width is the viewport less the page's gutters and the painted panel's padding (122px in Chrome, as measured), to at most
 * this: `--site-width-wide` (92rem) less its gutters (2 x 32px) and the panel's padding (2 x 24px).
 */
export const STAGE_SIDES_PX = 122;
export const STAGE_MAX_PX = 1360;
/** A window with a scrollbar of its own (not an overlay one) leaves the page this much less width; the stage is checked with and without. */
export const SCROLLBAR_PX = 17;

/** The stage is at least this tall (`--site-stage-height`: 31rem, or the viewport less 27rem, to 39rem), and always taller than its card plus its padding. */
export const STAGE_HEIGHT_PX = { least: 496, most: 624, viewportLess: 432 } as const;
export const STAGE_PADDING_PX = 48;

/**
 * The card's height at its width: the tallest of the six answers, which all share one cell (measured in Chrome at 1100 to 1920px wide with the six
 * cards of 9 December and today's two: at 391px wide the card is 495px tall, at 407 497, at 423 470, at 439 471, at 455 472, at 486 452, at 503 and
 * wider 422). A width between two measured ones takes the taller card of the two it lies between, so a box made from it is never too small.
 */
const CARD_HEIGHT_PX: readonly (readonly [number, number])[] = [[503, 422], [486, 452], [455, 472], [439, 472], [423, 471], [407, 497], [0, 497]];
export const cardHeightAt = (cardWidth: number): number => CARD_HEIGHT_PX.find(([from]) => cardWidth >= from)?.[1] ?? 497;

export interface Stage {
  readonly width: number;
  readonly height: number;
  readonly viewport: number;
  readonly card: { readonly width: number; readonly height: number };
}

/** The laptop stage in a window `viewport` wide and `viewportHeight` tall, with a scrollbar `scrollbar` px wide taking some of the width. */
export function stageAt(viewport: number, viewportHeight: number, scrollbar = 0): Stage {
  const width = Math.min(viewport - scrollbar - STAGE_SIDES_PX, STAGE_MAX_PX);
  const cardWidth = Math.min(CARD_MAX_PX, cardShareAt(viewport) * width);
  const cardHeight = cardHeightAt(cardWidth);
  const { least, most, viewportLess } = STAGE_HEIGHT_PX;
  const height = Math.max(Math.min(Math.max(viewportHeight - viewportLess, least), most), cardHeight + STAGE_PADDING_PX);
  return { card: { height: cardHeight, width: cardWidth }, height, viewport, width };
}

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/**
 * Where a place's mark is drawn: the box a mark of its size covers, or, when `lit`, the larger box of a mark the card draws on. Either box
 * is the largest the mark covers over a drift: it reaches DRIFT_PX above where the mark rests.
 */
export function markBox(spot: Spot, stage: Stage, lit: boolean): Box {
  const edge = (EDGE_PERCENT / 100) * stage.width;
  const middle = Math.min(Math.max(stage.width / 2 + ((spot.x - 50) * spreadAt(stage.viewport) * stage.width) / 100, edge), stage.width - edge);
  const centreY = (spot.y / 100) * stage.height;
  const side = TILE_PX[spot.size] * (lit ? AWAKE_SCALE : 1);
  return { bottom: centreY + side / 2, left: middle - side / 2, right: middle + side / 2, top: centreY - side / 2 - DRIFT_PX };
}

/** The card's box on the stage: centred. */
export function cardBox(stage: Stage): Box {
  return {
    bottom: (stage.height + stage.card.height) / 2,
    left: (stage.width - stage.card.width) / 2,
    right: (stage.width + stage.card.width) / 2,
    top: (stage.height - stage.card.height) / 2,
  };
}

/** Whether two boxes meet, or come within `gap` px of each other. */
export const boxesMeet = (a: Box, b: Box, gap: number): boolean =>
  a.left < b.right + gap && b.left < a.right + gap && a.top < b.bottom + gap && b.top < a.bottom + gap;

/** Whether a box lies inside the stage. */
export const insideStage = (box: Box, stage: Stage): boolean => box.left >= 0 && box.top >= 0 && box.right <= stage.width && box.bottom <= stage.height;
