// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";

import { slowDownCause } from "./source-status-words.ts";
import { midSentenceKind, singularNoun } from "./source-record-label.ts";

/** A recorded gap reason describes what happened during a sync. */
export function gapReasonSentence(reason: string | undefined, sourceName: string): string | null {
  switch (reason) {
    case "rate_limited":
    case "upstream_pressure":
      return slowDownCause(sourceName);
    case "temporary_unavailable":
      return "DataConnect could not finish copying these records.";
    case "connector_transform_failed":
      return "DataConnect can’t read these records yet.";
    case "retry_exhausted":
      return "DataConnect ran out of retries during the sync.";
    case "run_cap_deferred":
      return "The sync copied as much as one sync allows.";
    default:
      return null;
  }
}

/** What a gap with no entry above reads. The code prints beside it, labelled. */
export const UNKNOWN_GAP_SENTENCE = "Some records could not be copied, and DataConnect doesn’t know why.";

/** The sentence for any gap reason: the table's, or the unknown sentence. */
export function gapSentence(
  reason: string | undefined,
  sourceName: string,
  severity?: "informational"
): string {
  if (severity === "informational") {
    switch (reason) {
      case "not_available_in_mode":
        return "This item is not available with the settings you’ve chosen.";
      case "out_of_scope":
        return "This item is outside what you’ve chosen to collect.";
      case "user_disabled":
        return "This was turned off in your collection settings.";
      default:
        return "This item was not copied because it was marked informational.";
    }
  }
  return gapReasonSentence(reason, sourceName) ?? UNKNOWN_GAP_SENTENCE;
}

const SET_ASIDE_TAIL = "The rest keeps syncing.";

/**
 * The owner's sentence for items DataConnect set aside after several failed
 * tries (gap reason `quarantined`). `streamLabels` holds one entry per item:
 * the plain-word plural for that item's kind, or null when none is known. A
 * raw stream name is never shown. The one recorded fact (reason, "not
 * retriable", connector diagnosis) belongs in the folded technical details.
 * Returns null when there is no item.
 */
export function setAsideItemsSentence(
  streamLabels: readonly (string | null)[],
  source?: { displayName: string },
  keepSyncing = true,
): string | null {
  const count = streamLabels.length;
  if (count === 0) return null;
  const tail = keepSyncing ? ` ${SET_ASIDE_TAIL}` : "";
  const labels = new Set(streamLabels.map((label) => midSentenceKind(label, source)));
  const kind = labels.size === 1 ? ([...labels][0] ?? null) : null;
  if (count === 1) {
    const noun = (kind && singularNoun(kind)) || "item";
    return `1 ${noun} could not be copied after several tries, so DataConnect set it aside.${tail}`;
  }
  return `${formatCount(count, DEFAULT_LANGUAGE)} ${kind ?? "items"} could not be copied after several tries, so DataConnect set them aside.${tail}`;
}
