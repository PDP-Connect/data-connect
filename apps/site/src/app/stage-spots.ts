// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Where the opening's marks rest, in hundredths of the stage. Plain data and one function, so a test can read them
// without a browser. The stage (stage.tsx) draws what this gives it.

export interface Spot {
  readonly x: number;
  readonly y: number;
  /** 0 small and far, 1 middle, 2 large and near. */
  readonly size: 0 | 1 | 2;
}

/** For thirteen marks or more: fifteen spots in the left field, fifteen in the right. */
export const SPOTS: readonly Spot[] = [
  { size: 2, x: 17.5, y: 21 }, { size: 1, x: 6, y: 13 }, { size: 0, x: 26.5, y: 9 }, { size: 1, x: 9.5, y: 38 }, { size: 2, x: 21.5, y: 50 },
  { size: 0, x: 3.5, y: 58 }, { size: 1, x: 14, y: 68 }, { size: 2, x: 6.5, y: 84 }, { size: 0, x: 24.5, y: 76 }, { size: 1, x: 19, y: 90 },
  { size: 0, x: 12.5, y: 5 }, { size: 0, x: 28, y: 20.5 }, { size: 0, x: 2.5, y: 30 }, { size: 0, x: 27, y: 93 }, { size: 0, x: 15, y: 52 },
  { size: 2, x: 82, y: 19 }, { size: 1, x: 93.5, y: 11 }, { size: 0, x: 73.5, y: 8 }, { size: 1, x: 90, y: 36 }, { size: 2, x: 78.5, y: 49 },
  { size: 0, x: 96.5, y: 55 }, { size: 1, x: 86, y: 67 }, { size: 2, x: 93, y: 83 }, { size: 0, x: 75.5, y: 75 }, { size: 1, x: 81, y: 91 },
  { size: 0, x: 87, y: 4 }, { size: 0, x: 72.5, y: 30 }, { size: 0, x: 97.5, y: 28 }, { size: 0, x: 73, y: 93 }, { size: 0, x: 85, y: 51 },
];

/** The most marks the open layout holds; above it the full table is used. */
export const FEW_LIMIT = 12;

// The open layout, in hundredths of the stage. Each side is an arc that opens toward the card, like a pair of
// brackets around it: the marks at the top and bottom of a side are nearest the card, the ones in the middle are
// farthest. A thread runs from a mark toward the card, so on an arc it can never pass through another mark.
const ARC_TOP = 13;
const ARC_HEIGHT = 74;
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
 * For twelve marks or fewer. Marks go left, right, left, right in the order given, so neighbours in the list land on
 * opposite sides and no side ever has more than one mark over the other.
 */
export function fewSpots(count: number): Spot[] {
  const left = arc("left", Math.ceil(count / 2));
  const right = arc("right", Math.floor(count / 2));
  return Array.from({ length: count }, (_, index) => (index % 2 === 0 ? left[index / 2] : right[(index - 1) / 2])).filter((spot): spot is Spot => spot !== undefined);
}

/**
 * The spots for a number of marks, and which table they came from. Never two marks on one spot: with more marks than
 * spots the table's own length is all that is shown.
 */
export function spotsFor(count: number): { readonly density: "few" | "many"; readonly spots: readonly Spot[] } {
  if (count <= FEW_LIMIT) return { density: "few", spots: fewSpots(count) };
  return { density: "many", spots: SPOTS.slice(0, Math.min(count, SPOTS.length)) };
}
