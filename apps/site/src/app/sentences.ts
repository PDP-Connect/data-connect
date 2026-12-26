// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's sentences that name services or kinds of data, written from lists in life.ts: the opening's and the wall's. Each
// keeps only what the catalog holds for it, by the one reading of a service the page uses (stage-live.ts). Pure: the build and the browser (kinds-sentence.tsx) write
// the same words.

import { type Kind, OPENING_KINDS, WALL_KINDS } from "./life.ts";
import type { Services } from "./stage-live.ts";

/** "a, b and c". */
export const listOf = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

const wordsOf = (kinds: readonly Kind[]): string => listOf(kinds.map((kind) => kind.words));

/** The kinds that stay: those with at least one service in `services`, in the order given. */
export const kindsAmong = (kinds: readonly Kind[], services: ReadonlySet<string>): Kind[] => kinds.filter((kind) => kind.services.some((id) => services.has(id)));

/** The opening paragraph, in the two parts around the number of services; with nothing to name, it names nothing. */
const opening = (kinds: readonly Kind[]): string => `DataConnect gathers your ${kinds.length > 0 ? wordsOf(kinds) : "records"}`;
export const OPENING_END = "onto your own computer, so ChatGPT, Claude or any AI you choose can finally work with all of it.";

const wall = (kinds: readonly Kind[]): string =>
  `Sign in to a service once and DataConnect keeps your own copy of what is yours${kinds.length > 0 ? `: every ${wordsOf(kinds)}` : ""}.`;

/** Each sentence: the kinds it can name, which services hold one, and its words for the kinds that stay. */
export const SENTENCES = {
  opening: { among: "offered", kinds: OPENING_KINDS, write: opening },
  wall: { among: "signIn", kinds: WALL_KINDS, write: wall },
} as const satisfies Readonly<Record<string, { readonly among: keyof Services; readonly kinds: readonly Kind[]; readonly write: (kinds: readonly Kind[]) => string }>>;
export type SentenceName = keyof typeof SENTENCES;

/** The kinds a sentence names for a catalog's services. */
export const kindsFor = (which: SentenceName, services: Services): Kind[] => kindsAmong(SENTENCES[which].kinds, services[SENTENCES[which].among]);

/** The opening paragraph in one string, for the description in layout.tsx. With none offered, it counts none. */
export const openingParagraph = (services: Services, offered: number): string =>
  [opening(kindsFor("opening", services)), ...(offered > 0 ? [`from ${offered} services`] : []), OPENING_END].join(" ");
