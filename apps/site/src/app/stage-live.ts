// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What a catalog's services mean to the rest of the page, and how the browser's newer catalog reaches it. One rule decides the opening's cards,
// at build time (life.ts, momentsOnWall) and in the browser (stage.tsx): a card shows only when every service it draws on is on the wall,
// offered or in development, and a mark shows when its service is. A service in development is named as such, on its mark and under the card
// (development-line.tsx). A newer catalog can take cards and marks away from the page as it was built (a service it no longer lists at all) and
// move a service between "offered" and "in development"; it never adds a card or a mark.

import type { WallState } from "./catalog.ts";

/** A catalog's services on the wall, by what the page may say of them. `onWall` is every one it lists; `offered` is those a person can add today, each either by a `files` export or by `signIn`. */
export interface Services {
  readonly offered: ReadonlySet<string>;
  readonly onWall: ReadonlySet<string>;
  readonly files: ReadonlySet<string>;
  readonly signIn: ReadonlySet<string>;
}

/** The one reading of a wall state for the cards, the marks and the sentences alike. */
export function servicesIn({ files, tiers }: Pick<WallState, "files" | "tiers">): Services {
  const offered = Object.keys(tiers).filter((id) => tiers[id] === "offered");
  return { files: new Set(files), offered: new Set(offered), onWall: new Set(Object.keys(tiers)), signIn: new Set(offered.filter((id) => !files.includes(id))) };
}

/** A service as built, for the parts of the page that say which are in development. */
export interface BuiltService {
  readonly id: string;
  readonly offered: boolean;
}

/** Whether a service is in development now: by the newer catalog when the browser has one, else as built. */
export const inDevelopment = (service: BuiltService, live: Services | null): boolean => !(live ? live.offered.has(service.id) : service.offered);

/** The cards to show: the positions of those whose every service is on the wall, in the order given. `drawnFrom` is each card's services. */
export const cardsOnWall = (drawnFrom: readonly (readonly string[])[], onWall: ReadonlySet<string>): number[] =>
  drawnFrom.flatMap((services, index) => (services.every((id) => onWall.has(id)) ? [index] : []));

/**
 * What the stage shows once the browser knows the services on the wall of a newer catalog (`live`): the positions of the cards that
 * stay, in order, and the marks that go. Without one, the page as built: every card and every mark.
 */
export function stageNow(drawnFrom: readonly (readonly string[])[], marks: readonly string[], live: ReadonlySet<string> | null): { readonly cards: number[]; readonly gone: string[] } {
  if (live === null) return { cards: drawnFrom.map((_, index) => index), gone: [] };
  return { cards: cardsOnWall(drawnFrom, live), gone: marks.filter((id) => !live.has(id)) };
}

/** The card showing: the one chosen, or, when that card has gone, the first of those left. */
export const cardShowing = (cards: readonly number[], chosen: number): number => (cards.includes(chosen) ? chosen : (cards[0] ?? 0));

// The newer catalog's services, kept for the page. live-catalog.tsx fetches the catalog once and sets this; the stage and the sentences
// read it, whichever of them is ready first.
let live: Services | null = null;
const listeners = new Set<() => void>();

export const liveServices = (): Services | null => live;
export const noLiveServices = (): null => null;

export function setLiveServices(state: Pick<WallState, "files" | "tiers">): void {
  live = servicesIn(state);
  for (const listener of listeners) listener();
}

export function subscribeLiveServices(listener: () => void): () => void {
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
