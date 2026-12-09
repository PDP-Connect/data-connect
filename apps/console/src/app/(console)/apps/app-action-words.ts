// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const APP_ACCESS_REMOVAL_PARTIAL = "Some access could not be removed. Try again.";
export const APP_ACCESS_REMOVAL_UNKNOWN = "DataConnect doesn’t know why.";

/** The cause shown under "Access could not be removed.": only a cause DataConnect wrote itself, never the failure's own text. */
export function appAccessRemovalReason(message: string | null | undefined): string {
  return message === APP_ACCESS_REMOVAL_PARTIAL ? "Some of this access is still in place." : APP_ACCESS_REMOVAL_UNKNOWN;
}

export const APP_ACCESS_REMOVAL_FAILED = "Access could not be removed. Try again.";
export const APP_TECHNICAL_DETAILS_INTRO = "Ids, records and logs for whoever is helping you with a problem.";
