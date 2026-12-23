// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { UNKNOWN_CAUSE } from "../lib/source-status-words.ts";

export type AppAccessRemovalFailure = "changed" | "unknown";

export const NEW_ACCESS_ARRIVED = "New access was given while you were deciding. Check the list again.";

/** Render only a reason from the removal result, never the failure's own text. */
export function appAccessRemovalReason(reason: AppAccessRemovalFailure): string {
  return reason === "changed" ? NEW_ACCESS_ARRIVED : UNKNOWN_CAUSE;
}

export const APP_ACCESS_REMOVAL_FAILED = "Access could not be removed. Try again.";
export const APP_ACCESS_REMOVAL_PARTIAL = "Some access was removed, but some is still in place. Try again.";

/**
 * The removal notice a return page may render for a `remove_error` value.
 * Only the partial-removal message is told apart from total failure; any
 * other value is shown as the failure message, never as its own text.
 */
export function appAccessRemovalNotice(removeError: string | null | undefined): string | null {
  if (!removeError) {
    return null;
  }
  return removeError === APP_ACCESS_REMOVAL_PARTIAL ? APP_ACCESS_REMOVAL_PARTIAL : APP_ACCESS_REMOVAL_FAILED;
}
export const APP_TECHNICAL_DETAILS_INTRO = "IDs, records and logs for whoever is helping you with a problem.";
