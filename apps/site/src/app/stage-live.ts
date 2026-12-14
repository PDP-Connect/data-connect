// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which cards and marks the opening's stage shows, and how the browser's newer catalog reaches it. One rule decides the cards, at
// build time (life.ts, momentsOffered) and in the browser (stage.tsx): a card shows only when every service it draws on is offered.
// A newer catalog can only take cards and marks away from the page as it was built; it never adds one.

import type { WallTier } from "./catalog.ts";

/** The services a catalog offers: the ids of the wall's services whose tier is "offered". The one reading of "offered" for cards and marks alike. */
export const offeredIds = (tiers: Readonly<Record<string, WallTier>>): string[] => Object.keys(tiers).filter((id) => tiers[id] === "offered");

/** The cards to show: the positions of those whose every service is offered, in the order given. `drawnFrom` is each card's services. */
export const offeredCards = (drawnFrom: readonly (readonly string[])[], offered: ReadonlySet<string>): number[] =>
  drawnFrom.flatMap((services, index) => (services.every((id) => offered.has(id)) ? [index] : []));

/**
 * What the stage shows once the browser knows the offered services of a newer catalog (`live`): the positions of the cards that
 * stay, in order, and the marks that go. Without one, the page as built: every card and every mark.
 */
export function stageNow(drawnFrom: readonly (readonly string[])[], marks: readonly string[], live: ReadonlySet<string> | null): { readonly cards: number[]; readonly gone: string[] } {
  if (live === null) return { cards: drawnFrom.map((_, index) => index), gone: [] };
  return { cards: offeredCards(drawnFrom, live), gone: marks.filter((id) => !live.has(id)) };
}

/** The card showing: the one chosen, or, when that card has gone, the first of those left. */
export const cardShowing = (cards: readonly number[], chosen: number): number => (cards.includes(chosen) ? chosen : (cards[0] ?? 0));

// The newer catalog's offered services, kept for the stage. live-catalog.tsx fetches the catalog once and sets this; the stage reads it,
// whichever of the two is ready first.
let live: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

export const liveOffered = (): ReadonlySet<string> | null => live;
export const noLiveOffered = (): null => null;

export function setLiveOffered(ids: readonly string[]): void {
  live = new Set(ids);
  for (const listener of listeners) listener();
}

export function subscribeLiveOffered(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * How many tabs sit in a row where they wrap (a phone). Rows of at most three, as even as they can be: two or three tabs are one row,
 * four are two rows of two, five are three and two, six are two rows of three.
 */
export const tabColumns = (count: number): number => (count < 1 ? 1 : Math.ceil(count / Math.ceil(count / 3)));
