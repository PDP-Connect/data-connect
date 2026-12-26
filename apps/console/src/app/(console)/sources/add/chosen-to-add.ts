// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The data source the person just pressed in the Add list. That press is their yes to add it, so its page starts at
 * once instead of asking again. It lives in this page's memory only: an address someone opens, a new tab or a reload
 * carries no press, so none of them can install anything.
 */
let chosen: string | null = null;

/** Called with null when the list opens, so an earlier press never counts for a later visit. */
export function chooseToAdd(connectorKey: string | null): void {
  chosen = connectorKey;
}

export function wasChosenToAdd(connectorKey: string): boolean {
  return chosen === connectorKey;
}
