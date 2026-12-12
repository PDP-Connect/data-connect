// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The words a person reads for a way to reach this computer come from the way itself: the relay library writes
// them (`words` on each listed way). This file holds only the sentences the app writes once, with slots, for an
// assistant that keeps the address it was given. It names no way.
import { joinList } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";

/**
 * Said below a way whose address can stop working, when the list is for an assistant on the internet that keeps the
 * address it was given. `assistant` is the assistant's name from the page's own data.
 */
export const newAddressNote = (assistant: string): string => `You then have to add the new address to ${assistant}.`;

/**
 * Said above the list when the address is for an assistant on the internet and no way that keeps the same
 * address is ready on this computer. `assistant` is the assistant's name from the page's own data. `way` is
 * a way in this computer's list that keeps its address and is not ready yet, by name, and whether its data
 * says it needs an account that is free; or null when the list has none, and the second sentence is left out.
 */
export const stableAddressNeeded = (assistant: string, way: { name: string; freeAccount: boolean } | null): string =>
  `${assistant} needs an address that stays the same.${way ? ` One way to get one: ${way.name}${way.freeAccount ? ", with a free account" : ""}.` : ""}`;

/** Said once when an approved way changed and nothing a person can weigh did: only technical values moved. */
export const WAY_SETUP_CHANGED = "The way this address is set up has changed. What it costs and who can read it have not.";

type ChangedWayFacts = {
  cost: { kind: "free" | "unknown" | "paid"; summary: string };
  readers: { provider: boolean | null; others: string[] };
  address: { canChange: boolean };
};

/**
 * What an approved way now states, in the words of the way's own four sentences ("It now costs…", "Who can read what
 * passes through: …"). The library does not say which value moved, so each sentence states what the way says now.
 * Empty when the approval carries no typed facts; the caller then says only that the setup changed.
 */
export function changedWaySentences(facts: ChangedWayFacts | null | undefined): string[] {
  if (!facts?.cost || !facts.readers || !facts.address) return [];
  const { cost, readers, address } = facts;
  const costSentence = cost.kind === "free" ? "It now costs nothing." : cost.kind === "paid" ? `It now costs ${cost.summary.replace(/\.$/u, "")}.` : "What it costs is not known.";
  const who = readers.provider === null ? ["not known"] : [...(readers.provider ? ["the service that gives you the address"] : []), ...readers.others];
  const readersSentence = `Who can read what passes through: ${who.length === 0 ? "no one else" : joinList(who, DEFAULT_LANGUAGE)}.`;
  return [costSentence, readersSentence, address.canChange ? "Its address can change." : "Its address stays the same."];
}
