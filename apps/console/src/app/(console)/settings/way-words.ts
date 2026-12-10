// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The words a person reads for a way to reach this computer come from the way itself: the relay library writes
// them (`words` on each listed way). This file holds only the sentences the app writes once, with slots, for an
// assistant that keeps the address it was given. It names no way.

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
