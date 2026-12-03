// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { enumReading } from "../lib/enum-labels.ts";

/**
 * Why a source is not set to sync on its own. The reasons come from the
 * server's auto-enrolment check (`auto-enroll-eligible-schedules.ts`).
 * Anything not listed gets the shared unknown-value reading (`enumReading`).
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
  return enumReading(reason).text;
}
