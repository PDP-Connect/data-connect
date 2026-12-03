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

const SET_ASIDE_TAIL = "The rest keeps syncing.";

/** "messages" -> "message". Null when the plain word has no safe singular here. */
function singularNoun(plural: string): string | null {
  if (/ies$/i.test(plural)) return plural.replace(/ies$/i, "y");
  if (/[^s]s$/i.test(plural)) return plural.slice(0, -1);
  return null;
}

/**
 * The owner's sentence for items DataConnect set aside after several failed
 * tries (gap reason `quarantined`). `streamLabels` holds one entry per item:
 * the plain-word plural for that item's kind, or null when none is known. A
 * raw stream name is never shown. The one recorded fact (reason, "not
 * retriable", connector diagnosis) belongs in the folded technical details.
 * Returns null when there is no item.
 */
export function setAsideItemsSentence(streamLabels: readonly (string | null)[]): string | null {
  const count = streamLabels.length;
  if (count === 0) return null;
  const labels = new Set(streamLabels.map((label) => label?.trim().replace(/^your\s+/i, "").toLowerCase() ?? null));
  const kind = labels.size === 1 ? ([...labels][0] ?? null) : null;
  if (count === 1) {
    const noun = (kind && singularNoun(kind)) || "item";
    return `1 ${noun} could not be copied after several tries, so DataConnect set it aside. ${SET_ASIDE_TAIL}`;
  }
  return `${count.toLocaleString("en-US")} ${kind ?? "items"} could not be copied after several tries, so DataConnect set them aside. ${SET_ASIDE_TAIL}`;
}
