// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Plain feedback shown before the raw server response inside folded Details. */
export const ACTION_ERROR_COPY = "This could not be done. Try again.";

/** The radio for the safe default; the button that follows it keeps `REMOVE_KEEP_LABEL`. */
export const REMOVE_KEEP_CHOICE = "Keep its saved records";
/** The question under the removal panel's already visible heading. */
export const REMOVE_RECORDS_QUESTION = "What should happen to its saved records?";
export const REMOVE_ERASE_LABEL = "Also delete its saved records";
export const REMOVE_ERASE_SUBMIT_LABEL = "Remove and delete records";

/** A removal that stopped before it changed anything. */
export const removalChangedNothing = (name: string) => `${name} was not removed. Nothing changed. Try again.`;
export const removeSourceLabel = (name: string) => `Remove ${name}`;
export const removeSourceConsequence = (name: string) =>
  `Stops syncing ${name}. You choose whether to keep its saved records.`;
