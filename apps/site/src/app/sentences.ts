// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's two sentences that list kinds of data (the opening's and the wall's), written from OPENING_KINDS and WALL_KINDS in life.ts.
// A kind with no service offered is left out, by the one reading of "offered" the cards use (stage-live.ts), so a sentence never promises a
// kind of data a person cannot get today. Pure: the build and the browser (kinds-sentence.tsx) write the same words.

import type { Kind } from "./life.ts";

/** "a, b and c". */
export const listOf = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * The kinds that stay: those with at least one service in `offered`, in the order given. With no `offered` (no newer catalog known),
 * every kind stays. A kind never comes back once it is out, because the browser filters the kinds the build kept.
 */
export const kindsOffered = (kinds: readonly Kind[], offered: ReadonlySet<string> | null): Kind[] =>
  offered === null ? [...kinds] : kinds.filter((kind) => kind.services.some((id) => offered.has(id)));

/** The opening sentence for the kinds that stay; with none, it names no kind. */
export const openingSentence = (kinds: readonly Kind[]): string =>
  `DataConnect gathers your ${kinds.length > 0 ? listOf(kinds.map((kind) => kind.words)) : "data"} onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.`;

/** The wall's sentence for the kinds that stay; with none, it drops its list. */
export const wallSentence = (kinds: readonly Kind[]): string =>
  `Sign in to a service once and DataConnect keeps your own copy of what is yours${kinds.length > 0 ? `: every ${listOf(kinds.map((kind) => kind.words))}` : ""}, kept current on a schedule you set.`;

export const SENTENCES = { opening: openingSentence, wall: wallSentence } as const;
export type SentenceName = keyof typeof SENTENCES;
