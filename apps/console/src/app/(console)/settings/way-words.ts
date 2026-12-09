// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The words a person reads for a way to reach this computer come from the way itself: the relay
// library writes its title, line, sentence name and reader (`person`) and says whether it is offered.
// This file holds only what is true for any way: how those words are read, and the sentences the app
// writes once with slots. It names no way.

type Known<T> = { known: true; value: T } | { known: false; reason: string };

/** What a catalog row says about its words. Both are absent when the library sends none. */
export type WayFacts = {
  person?: { title: Known<string>; line: Known<string>; sentenceName: Known<string>; reader: Known<string> };
  offered?: Known<boolean>;
};

export type WayWords = {
  /** The row's name in the list. */
  title: string;
  /** The row's one line under its name. */
  line: string;
  /** The way's name inside a sentence, for example "Couldn't reach Tailscale". Lower case where the name is a common noun. */
  sentenceName: string;
  /** Who may read what passes through, as the subject of a sentence. */
  reader: string;
};

const text = (field: Known<string> | undefined): string | null =>
  field?.known === true && field.value.trim() !== "" ? field.value : null;

/**
 * The way's words, or null when the library did not give all four. One rule: a way whose words are
 * unknown is never shown under a guessed name, so it is not listed.
 */
export function wayWords(way: WayFacts | null | undefined): WayWords | null {
  const person = way?.person;
  const title = text(person?.title);
  const line = text(person?.line);
  const sentenceName = text(person?.sentenceName);
  const reader = text(person?.reader);
  return title && line && sentenceName && reader ? { title, line, sentenceName, reader } : null;
}

/** The words of the way with this id in a catalog, or null when the catalog is not loaded, lacks the way or gives it no words. */
export const wayWordsById = (inventory: { providers: ReadonlyArray<WayFacts & { providerId: string }> } | null | undefined, providerId: string): WayWords | null =>
  wayWords(inventory?.providers.find((item) => item.providerId === providerId));

/** True only when the library says the way can run. Unknown and absent are not offered. */
export const isOffered = (way: WayFacts): boolean => way.offered?.known === true && way.offered.value === true;

/** The one rule for a name that starts a sentence or a heading. */
export const capitalized = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** The way's name inside a sentence. A way with no words is "the service", never the dependency's own label or id. */
export const serviceName = (words: WayWords | null): string => words?.sentenceName ?? "the service";
/** The way's name where a capital starts it (a heading, the start of a sentence). */
export const serviceHeading = (words: WayWords | null): string => capitalized(serviceName(words));
/** Who may read what passes through, as the subject of a sentence. */
export const readerName = (words: WayWords | null): string => words?.reader ?? serviceHeading(null);

/**
 * Said below the line of a way whose address can stop working, when the list is for an assistant on
 * the internet that keeps the address it was given. `assistant` is the assistant's name from the page's own data.
 */
export const newAddressNote = (assistant: string): string => `You then have to add the new address to ${assistant}.`;

/**
 * Said below the line of a way whose library data does not say whether its address stays the same, when the
 * list is for an assistant on the internet. It names no cause and does not call the address temporary.
 */
export const UNKNOWN_ADDRESS_NOTE = "DataConnect can't tell if this address will stay the same. If it changes, give the assistant the new address.";

/**
 * Said above the list when the address is for an assistant on the internet and no way that keeps the same
 * address is ready on this computer. `assistant` is the assistant's name from the page's own data. `way` is
 * a way in this computer's list that keeps its address and is not ready yet, by name, and whether its data
 * says it needs an account that is free; or null when the list has none, and the second sentence is left out.
 */
export const stableAddressNeeded = (assistant: string, way: { name: string; freeAccount: boolean } | null): string =>
  `${assistant} needs an address that stays the same.${way ? ` One way to get one: ${way.name}${way.freeAccount ? ", with a free account" : ""}.` : ""}`;

export type AddressStability = "stable" | "ephemeral";
type WayAddress = { addressStability?: Known<AddressStability> };

/** The reported address kind. When the library does not say, it is unknown: neither "temporary" nor "keeps its address". */
export function wayAddressStability({ addressStability }: WayAddress): AddressStability | "unknown" {
  return addressStability?.known === true ? addressStability.value : "unknown";
}

/** An unknown port leaves the note undecided. A known port settles whether there is a note. */
export function addressPortNote(hasPort: boolean | undefined, note?: string | null): string | null | undefined {
  if (hasPort === undefined) return undefined;
  return hasPort && note?.trim() ? note : null;
}

export const SETUP_APPROVAL_DETAILS = "Everything this approval covers";
export const PARTIAL_SETUP_APPROVAL_DETAILS = "What is known so far about this approval";
export const READER_UNSTATED = "This way does not say who can read what passes through.";
/** Link text for a step's address when the library sends no words for it. */
export const SETUP_INPUT_SOURCE = "Where to get it";
export const TRAFFIC_READERS_LABEL = "Who can read the traffic";

/** What a setup step or its input says in the library's words for a person. Absent when the library sends none. */
export type StepFacts = { person?: { title: string; obtainHelp: string | null; fieldLabel: string | null } };
export type StepWords = {
  /** What the person is asked to do, as a heading. */
  title: string | null;
  /** One line saying where to get what is asked for. The address it points to is the step's own `obtainUrl`. */
  obtainHelp: string | null;
  /** What the field is called. */
  fieldLabel: string | null;
};

const present = (value: string | null | undefined): string | null => (value && value.trim() !== "" ? value : null);

/** A step's words. The step (action) and its input each may carry them; the step's own come first. */
export function stepWords(action: StepFacts, input?: StepFacts | null): StepWords {
  return {
    title: present(action.person?.title) ?? present(input?.person?.title),
    obtainHelp: present(action.person?.obtainHelp) ?? present(input?.person?.obtainHelp),
    fieldLabel: present(input?.person?.fieldLabel) ?? present(action.person?.fieldLabel),
  };
}
