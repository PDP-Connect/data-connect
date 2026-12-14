// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Where the opening's marks rest, in hundredths of the stage. Plain data and a few functions, so a test can read them
// without a browser. The stage (stage.tsx) draws what this gives it. The stage has a fixed set of places that fit around its card with
// none touching another, at any count (stage-spots.test.ts, in pixels, from stage-geometry.ts): a number of marks up to PLACES each
// take one, and more marks than that do not fit, so the services that cannot have a mark are the ones no card draws on (markOrder);
// the wall is where every service is.

export interface Spot {
  readonly x: number;
  readonly y: number;
  /** 0 small and far, 1 middle, 2 large and near. */
  readonly size: 0 | 1 | 2;
}

// The open layout, in hundredths of the stage. Each side is an arc that opens toward the card, like a pair of
// brackets around it: the marks at the top and bottom of a side are nearest the card, the ones in the middle are
// farthest. A thread runs from a mark toward the card, so on an arc it can never pass through another mark.
const ARC_TOP = 10;
const ARC_HEIGHT = 80;
const ARC = { left: { far: 7.5, near: 19.5 }, right: { far: 92.5, near: 80 } } as const;

function arc(side: "left" | "right", count: number): Spot[] {
  return Array.from({ length: count }, (_, index) => {
    const along = count === 1 ? 0.5 : index / (count - 1);
    // Between a round bracket and a chevron: round alone crowds the middle marks, a chevron alone looks drawn with a ruler.
    const depth = (Math.sin(Math.PI * along) + 1 - Math.abs(2 * along - 1)) / 2;
    const { far, near } = ARC[side];
    // Large and small alternate down a side, and the two sides start on different sizes, so the sides do not mirror.
    const large = index % 2 === (side === "left" ? 0 : 1);
    return { size: large ? 2 : 1, x: Math.round((near + (far - near) * depth) * 10) / 10, y: Math.round((ARC_TOP + ARC_HEIGHT * along) * 10) / 10 };
  });
}

/**
 * For PLACES marks or fewer. Marks go left, right, left, right in the order given, so neighbours in the list land on
 * opposite sides and no side ever has more than one mark over the other.
 */
export function fewSpots(count: number): Spot[] {
  const left = arc("left", Math.ceil(count / 2));
  const right = arc("right", Math.floor(count / 2));
  return Array.from({ length: count }, (_, index) => (index % 2 === 0 ? left[index / 2] : right[(index - 1) / 2])).filter((spot): spot is Spot => spot !== undefined);
}

/** The most marks the stage holds: five down each side. Five is the most a side can hold with no two of its marks touching, lit or at rest, on the shortest stage. */
export const PLACES = 10;

/**
 * The spots for a number of marks, never more than PLACES, and never two marks on one spot: with more marks than places only the places
 * are filled.
 */
export const spotsFor = (count: number): readonly Spot[] => fewSpots(Math.min(Math.max(count, 0), PLACES));

/**
 * The order marks take places in, so that the places always go to the marks the cards draw on. `drawnFrom` is, for each card the stage
 * can show, the services it draws on. Every service any card draws on comes first, in the order given; the rest follow in the order
 * given and take what is left. Whichever card is showing, each service it draws on has its place, when the places are enough for every
 * service any card draws on (stage-spots.test.ts holds that for the cards the page has).
 */
export function markOrder<T extends { readonly id: string }>(marks: readonly T[], drawnFrom: readonly (readonly string[])[]): T[] {
  const drawn = new Set(drawnFrom.flat());
  return [...marks.filter((mark) => drawn.has(mark.id)), ...marks.filter((mark) => !drawn.has(mark.id))];
}
