// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's sentences that name services or kinds of data, written from lists in life.ts: the opening's, the wall's, and the one about exported
// files. Each keeps only what the catalog holds for it, by the one reading of a service the page uses (stage-live.ts), so a sentence never promises
// what a person cannot get today, nor a schedule for a service that works from a file. Pure: the build and the browser (kinds-sentence.tsx) write
// the same words.

import { IN_DEVELOPMENT } from "./catalog.ts";
import { FILE_KINDS, type Kind, OPENING_KINDS, WALL_KINDS } from "./life.ts";
import type { Services } from "./stage-live.ts";

/** "a, b and c". */
export const listOf = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

const wordsOf = (kinds: readonly Kind[]): string => listOf(kinds.map((kind) => kind.words));

/** The kinds that stay: those with at least one service in `services`, in the order given. */
export const kindsAmong = (kinds: readonly Kind[], services: ReadonlySet<string>): Kind[] => kinds.filter((kind) => kind.services.some((id) => services.has(id)));

/** The opening paragraph's first sentence; with nothing to name, it names nothing. */
const opening = (kinds: readonly Kind[]): string =>
  `DataConnect copies your own records ${kinds.length > 0 ? `from services like ${wordsOf(kinds)} ` : ""}onto your own computer, so the AI you choose can answer from them.`;

/** How a service a person signs in to gets newer records. The app refuses a schedule for some of them, such as Chase and Uber (getScheduleIneligibilityReason), and the catalog does not say which. */
export const UPDATES = "Some services update on a schedule. Others update when you choose Sync now.";

const wall = (kinds: readonly Kind[]): string =>
  `Sign in to a service and DataConnect keeps your own copy of what is yours${kinds.length > 0 ? `, such as ${wordsOf(kinds)}` : ""}. ${UPDATES}`;

/** The services that work from a file, said after the wall's sentence; nothing when there are none. */
const files = (kinds: readonly Kind[]): string => (kinds.length > 0 ? `${wordsOf(kinds)} ${kinds.length === 1 ? "works" : "work"} from a file you export.` : "");

/** Each sentence: the kinds it can name, which services hold one, and its words for the kinds that stay. */
export const SENTENCES = {
  files: { among: "files", kinds: FILE_KINDS, write: files },
  opening: { among: "offered", kinds: OPENING_KINDS, write: opening },
  wall: { among: "signIn", kinds: WALL_KINDS, write: wall },
} as const satisfies Readonly<Record<string, { readonly among: keyof Services; readonly kinds: readonly Kind[]; readonly write: (kinds: readonly Kind[]) => string }>>;
export type SentenceName = keyof typeof SENTENCES;

/** The kinds a sentence names for a catalog's services. */
export const kindsFor = (which: SentenceName, services: Services): Kind[] => kindsAmong(SENTENCES[which].kinds, services[SENTENCES[which].among]);

/** What follows the opening's sentence: the number offered (the page puts a <Count> before these words) and what the rest are. */
export const WORK_TODAY = "data sources work today.";
export const MORE = `More are ${IN_DEVELOPMENT}.`;

/** The opening paragraph in one string, for the description in layout.tsx. With none offered, it counts none. */
export const openingParagraph = (services: Services, offered: number): string =>
  [opening(kindsFor("opening", services)), ...(offered > 0 ? [`${offered} ${WORK_TODAY}`] : []), MORE].join(" ");
