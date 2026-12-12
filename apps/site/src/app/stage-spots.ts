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

/**
 * For twelve marks or fewer: the first N of these, in this order. It alternates left and right, so any N from 8 to
 * 12 is balanced, and the six near marks come first so a small number still reads as chosen.
 */
export const FEW_SPOTS: readonly Spot[] = [
  { size: 2, x: 19, y: 24 }, { size: 2, x: 81, y: 22 }, { size: 2, x: 8, y: 50 }, { size: 2, x: 92, y: 52 }, { size: 2, x: 20, y: 76 }, { size: 2, x: 80, y: 78 },
  { size: 1, x: 7, y: 16 }, { size: 1, x: 93.5, y: 14 }, { size: 1, x: 24.5, y: 50 }, { size: 1, x: 75.5, y: 49 }, { size: 1, x: 9, y: 88 }, { size: 1, x: 91, y: 90 },
];

/**
 * The spots for a number of marks, and which table they came from. Never two marks on one spot: with more marks than
 * spots the table's own length is all that is shown.
 */
export function spotsFor(count: number): { readonly density: "few" | "many"; readonly spots: readonly Spot[] } {
  const few = count <= FEW_SPOTS.length;
  const table = few ? FEW_SPOTS : SPOTS;
  return { density: few ? "few" : "many", spots: table.slice(0, Math.min(count, table.length)) };
}
