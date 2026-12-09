// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Plain feedback shown before the raw server response inside folded Details. */
export const ACTION_ERROR_COPY = "This could not be done. Try again.";
/** Said when the server refuses to change an installed connector for someone who does not run the server. */
export const UPDATE_NOT_ALLOWED_COPY = "Ask the person who runs this server to update it.";

/** The radio for the safe default; the button that follows it keeps `REMOVE_KEEP_LABEL`. */
export const REMOVE_KEEP_CHOICE = "Keep its saved records";
export const REMOVE_ERASE_LABEL = "Also delete its saved records";
export const REMOVE_ERASE_SUBMIT_LABEL = "Delete the records and remove";

export const removeSourceLabel = (name: string) => `Remove ${name}`;
export const removeSourceConsequence = (name: string) =>
  `Stops syncing ${name}. You choose whether to keep its saved records.`;
