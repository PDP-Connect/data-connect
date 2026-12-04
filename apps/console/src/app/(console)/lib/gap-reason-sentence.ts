// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { slowDownCause } from "./source-status-words.ts";

/** A recorded gap reason describes what happened during a sync. */
export function gapReasonSentence(reason: string | undefined, sourceName: string): string | null {
  switch (reason) {
    case "rate_limited":
    case "upstream_pressure":
      return slowDownCause(sourceName);
    case "temporary_unavailable":
      return "DataConnect could not finish copying these records.";
    case "retry_exhausted":
      return "DataConnect ran out of retries during the sync.";
    case "run_cap_deferred":
      return "The sync copied as much as one sync allows.";
    default:
      return null;
  }
}

/** What a gap with no entry above reads. The code prints beside it, labelled. */
export const UNKNOWN_GAP_SENTENCE = "Some records could not be copied, and DataConnect doesn't know why.";

/** The sentence for any gap reason: the table's, or the unknown sentence. */
export function gapSentence(
  reason: string | undefined,
  sourceName: string,
  severity?: "informational"
): string {
  if (severity === "informational") {
    switch (reason) {
      case "not_available_in_mode":
        return "This item is not available with the settings you've chosen.";
      case "out_of_scope":
        return "This item is outside what you've chosen to collect.";
      case "user_disabled":
        return "This was turned off in your collection settings.";
      default:
        return "This item was not copied because it was marked informational.";
    }
  }
  return gapReasonSentence(reason, sourceName) ?? UNKNOWN_GAP_SENTENCE;
}
