// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { slowDownSentence } from "./source-status-words.ts";

/**
 * The owner's sentence for the reason recorded on a source's pending gap. The
 * server sends only the reason code, and only for a reason DataConnect retries
 * by itself. Where the page already words a cause, this reuses that sentence;
 * it keeps no second copy. A code with no sentence here adds nothing.
 */
export function gapReasonSentence(reason: string | undefined, sourceName: string): string | null {
  switch (reason) {
    case "rate_limited":
    case "upstream_pressure":
      return slowDownSentence(sourceName);
    case "temporary_unavailable":
      return "DataConnect could not finish this yet. The next sync tries again.";
    case "retry_exhausted":
      return "DataConnect ran out of retries in this sync. The next sync continues from here.";
    case "run_cap_deferred":
      return "This sync copied as much as one sync allows. The next sync copies the rest.";
    default:
      return null;
  }
}

/** What a gap with no entry above reads. The code prints beside it, labelled. */
export const UNKNOWN_GAP_SENTENCE = "Some records could not be copied, and DataConnect doesn't know why.";

/** The sentence for any gap reason: the table's, or the unknown sentence. */
export function gapSentence(reason: string | undefined, sourceName: string): string {
  return gapReasonSentence(reason, sourceName) ?? UNKNOWN_GAP_SENTENCE;
}
