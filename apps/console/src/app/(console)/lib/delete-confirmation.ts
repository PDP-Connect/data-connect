// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The value of the "Also delete its saved records" choice in the remove form. */
export const ERASE_CHOICE = "erase";

/**
 * The server's own check that a delete was asked for in full: the person picked
 * the erase choice and typed the data source's name as the server resolves it.
 * Returns the reason to refuse, or null when the delete may go ahead. Nothing in
 * the browser is trusted for this.
 */
export function deleteRefusal(input: {
  choice: string;
  typedName: string;
  resolvedName: string | null;
}): string | null {
  if (input.choice !== ERASE_CHOICE) {
    return "Choose to delete the saved records to continue. Nothing was erased.";
  }
  if (input.resolvedName === null || input.typedName !== input.resolvedName) {
    return "Type the data source's name exactly to confirm deletion. Nothing was erased.";
  }
  return null;
}
