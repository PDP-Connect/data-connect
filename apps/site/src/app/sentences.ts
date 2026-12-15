// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The wall's sentence, which lists kinds of data one at a time, written from WALL_KINDS in life.ts; and the opening paragraph, whose five kinds are fixed words (OPENING_KINDS)
// around the number of services the wall shows.
// A kind with no service offered is left out, by the one reading of "offered" the cards use (stage-live.ts), so a sentence never promises a
// kind of data a person cannot get today. Pure: the build and the browser (kinds-sentence.tsx) write the same words.

import { type Kind, OPENING_KINDS } from "./life.ts";

/** "a, b and c". */
export const listOf = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * The kinds that stay: those with at least one service in `offered`, in the order given. With no `offered` (no newer catalog known),
 * every kind stays. A kind never comes back once it is out, because the browser filters the kinds the build kept.
 */
export const kindsOffered = (kinds: readonly Kind[], offered: ReadonlySet<string> | null): Kind[] =>
  offered === null ? [...kinds] : kinds.filter((kind) => kind.services.some((id) => offered.has(id)));

/**
 * The opening paragraph, in two parts around the number of services the wall shows (the page puts a <Count> between them, so a newer catalog can
 * change the number; the description in layout.tsx writes it in). The five kinds are fixed words, whatever is offered: life.test.ts holds each to a
 * service the wall shows.
 */
export const OPENING = {
  after: " services onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.",
  before: `DataConnect gathers your ${listOf(OPENING_KINDS.map((kind) => kind.words))} from `,
} as const;

/** The opening paragraph for a number of services. */
export const openingParagraph = (services: number): string => `${OPENING.before}${services}${OPENING.after}`;

/** The wall's sentence for the kinds that stay; with none, it drops its list. */
export const wallSentence = (kinds: readonly Kind[]): string =>
  `Sign in to a service once and DataConnect keeps your own copy of what is yours${kinds.length > 0 ? `: every ${listOf(kinds.map((kind) => kind.words))}` : ""}, kept current on a schedule you set.`;

export const SENTENCES = { wall: wallSentence } as const;
export type SentenceName = keyof typeof SENTENCES;
