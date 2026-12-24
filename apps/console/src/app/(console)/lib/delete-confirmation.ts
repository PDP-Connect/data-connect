// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The value of the "Also delete its saved records" choice in the remove form. */
export const ERASE_CHOICE = "erase";

/**
 * The server's own check that a delete was asked for in full: the person picked
 * the erase choice and typed the data source's name as the server resolves it.
 * A form that said there is nothing to erase asks for no name; its delete goes
 * ahead only if the server still finds no records (`onlyIfEmpty`).
 * Returns the reason to refuse, or null when the delete may go ahead. Nothing in
 * the browser is trusted for this.
 */
export function deleteRefusal(input: {
  choice: string;
  nothingToErase?: boolean;
  typedName: string;
  resolvedName: string | null;
}): string | null {
  if (input.choice !== ERASE_CHOICE) {
    return "Choose to delete the saved records to continue. Nothing was erased.";
  }
  if (input.resolvedName === null || (!input.nothingToErase && input.typedName !== input.resolvedName)) {
    return "Type the data source’s name exactly to confirm deletion. Nothing was erased.";
  }
  return null;
}

/**
 * The connection a remove form names, found by its one canonical `connection_id`.
 * The remove forms post that id and nothing else, so an instance alias never
 * matches here: there is no second id to fall back to.
 */
export function connectionForRemoval<T extends { connection_id: string }>(
  summaries: readonly T[],
  connectionId: string
): T | null {
  return summaries.find((item) => item.connection_id === connectionId) ?? null;
}
