// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Where the opening's marks rest, in hundredths of the stage, as on 9 December: thirty places, fifteen in the left field and fifteen in the right,
// in three sizes. Plain data and a few functions, so a test can read them without a browser. The stage (stage.tsx) draws what this gives it: the
// mark at position i of the marks it is given rests at place i (STAGE_TILES in life.ts is in this order). stage-spots.test.ts checks, in pixels
// (stage-geometry.ts), that the places keep their marks clear of each other, of the card and of the stage's edge.

export interface Spot {
  readonly x: number;
  readonly y: number;
  /** 0 small and far, 1 middle, 2 large and near. */
  readonly size: 0 | 1 | 2;
}

// Where each mark rests: fifteen in the left field, fifteen in the right. These are the places of 9 December, except four marks moved a point or two sideways
// (chase, youtube, amazon, ynab): on 9 December they touched a neighbour, or came within a few pixels of the card, in some laptop windows.
export const SPOTS: readonly Spot[] = [
  { size: 2, x: 17.5, y: 21 }, { size: 1, x: 6, y: 13 }, { size: 0, x: 26.5, y: 9 }, { size: 1, x: 11.5, y: 38 }, { size: 2, x: 21.5, y: 50 },
  { size: 0, x: 3.5, y: 58 }, { size: 1, x: 14, y: 68 }, { size: 2, x: 6.5, y: 84 }, { size: 0, x: 24.5, y: 76 }, { size: 1, x: 19, y: 90 },
  { size: 0, x: 12.5, y: 5 }, { size: 0, x: 27, y: 20.5 }, { size: 0, x: 2.5, y: 30 }, { size: 0, x: 27, y: 93 }, { size: 0, x: 15, y: 52 },
  { size: 2, x: 82, y: 19 }, { size: 1, x: 93.5, y: 11 }, { size: 0, x: 73.5, y: 8 }, { size: 1, x: 88, y: 36 }, { size: 2, x: 78.5, y: 49 },
  { size: 0, x: 96.5, y: 55 }, { size: 1, x: 86, y: 67 }, { size: 2, x: 93, y: 83 }, { size: 0, x: 75.5, y: 75 }, { size: 1, x: 81, y: 91 },
  { size: 0, x: 87, y: 4 }, { size: 0, x: 73.5, y: 30 }, { size: 0, x: 97.5, y: 28 }, { size: 0, x: 73, y: 93 }, { size: 0, x: 85, y: 51 },
];

/** The most marks the stage holds. */
export const PLACES = SPOTS.length;

/** The spots for a number of marks, never more than PLACES: the first places, in order, one for each. */
export const spotsFor = (marks: number): readonly Spot[] => SPOTS.slice(0, Math.min(Math.max(marks, 0), PLACES));

/**
 * The order the phone shows marks in (one block of them above the card, at most PHONE_MARKS): every service any card draws on comes first, in the
 * order given, then the rest in the order given. So whichever card is showing, the marks it lights are among those shown, when the phone's places
 * are enough for every service any card draws on (stage-spots.test.ts holds that for the cards the page has).
 */
export function markOrder<T extends { readonly id: string }>(marks: readonly T[], drawnFrom: readonly (readonly string[])[]): T[] {
  const drawn = new Set(drawnFrom.flat());
  return [...marks.filter((mark) => drawn.has(mark.id)), ...marks.filter((mark) => !drawn.has(mark.id))];
}

/** How many marks the phone shows: three rows of five. */
export const PHONE_MARKS = 15;
