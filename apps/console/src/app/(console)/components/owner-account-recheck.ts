// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The window event the account menu (shell-account.tsx) listens for to read who is signed in again. */
export const OWNER_ACCOUNT_RECHECK_EVENT = "pdpp:owner-account-recheck";

/**
 * Ask the account menu to read who is signed in again, now. The menu reads the account when a page loads
 * and when the window regains focus; a page that has just changed what the account shows (the admin's name)
 * calls this so the menu does not keep the old one until a reload. A page imports this file, not the menu.
 */
export function requestOwnerAccountRecheck(): void {
  window.dispatchEvent(new window.Event(OWNER_ACCOUNT_RECHECK_EVENT));
}
