// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The permission page's left column, which stays in view beside the list while it fits. The lengths live here once:
 * the script decides with them, and the styles read them as custom properties.
 */

export const LEFT_COLUMN = {
  /** From the window's top to the first part. */
  top: 28,
  /** Between the two parts. */
  gap: 16,
  /** Under the lower part, above the foot. */
  below: 12,
  /** The least height the lower part is worth scrolling in. */
  usable: 160,
} as const;

const reserved = LEFT_COLUMN.top + LEFT_COLUMN.gap + LEFT_COLUMN.below;

/** The measured heights: the upper part, and the foot while it is pinned to the window (0 while it is not). */
export interface LeftColumnHeights {
  identity: number;
  foot: number;
}

/**
 * Whether the column stays in view: its lower part must have a usable height, or all of its own when that is less,
 * in what the window leaves. Otherwise the column scrolls with the page.
 */
export function leftColumnStays({ after, foot, identity, viewport }: LeftColumnHeights & { after: number; viewport: number }): boolean {
  return viewport - identity - foot - reserved >= Math.min(after, LEFT_COLUMN.usable);
}

/** The lengths the styles of a column that stays in view are written with. */
export function leftColumnVariables({ foot, identity }: LeftColumnHeights): Record<string, string> {
  return {
    "--identity-height": `${identity}px`,
    "--foot-height": `${foot}px`,
    "--stick-top": `${LEFT_COLUMN.top}px`,
    "--stick-gap": `${LEFT_COLUMN.gap}px`,
    "--stick-reserved": `${reserved}px`,
  };
}
