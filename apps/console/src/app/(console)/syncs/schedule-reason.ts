// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Shown when DataConnect has no wording for a value it was given. The code is printed beside it. */
export const UNKNOWN_VALUE_SENTENCE = "DataConnect doesn't have a name for this value yet.";

/**
 * Why a source is not set to sync on its own. The reasons come from the
 * server's auto-enrolment check (`auto-enroll-eligible-schedules.ts`).
 * Anything not listed gets the neutral sentence.
 */
export function scheduleReasonSentence(reason: string): string {
  if (reason === "recommended_mode=paused") {
    return "This connector asks to be run by hand, so it is not set to sync on its own.";
  }
  if (reason === "manifest declares no capabilities") {
    return "This connector does not say what it can copy, so it is not set to sync on its own.";
  }
  if (reason === "manifest declares an unsupported auth requirement") {
    return "This connector needs a sign-in DataConnect cannot repeat on its own, so it is not set to sync on its own.";
  }
  if (reason === "schedule enrollment failed") {
    return "DataConnect could not set up a schedule for this source.";
  }
  if (reason.startsWith("derived_mode=")) {
    return "This connector may need you to be there, so it is not set to sync on its own.";
  }
  return UNKNOWN_VALUE_SENTENCE;
}
