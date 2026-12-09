// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type AppAccessRemovalFailure = "partial" | "unknown";

/** Render only a reason from the removal result, never the failure's own text. */
export function appAccessRemovalReason(reason: AppAccessRemovalFailure): string {
  return reason === "partial" ? "Some of this access is still in place." : "DataConnect doesn’t know why.";
}

export const APP_ACCESS_REMOVAL_FAILED = "Access could not be removed. Try again.";
export const APP_TECHNICAL_DETAILS_INTRO = "Ids, records and logs for whoever is helping you with a problem.";
