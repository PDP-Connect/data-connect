// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Timeline-event and whole-trace status projections for the audit DETAIL page.
 *
 * Pure (no RSC / next imports) so the honesty discipline below is unit-testable,
 * the same reason `trace-endorse-status.ts` exists — and it builds on that
 * module rather than restating a second, divergent notion of "what does this
 * status mean". A status the console does not recognise is indeterminate; it
 * must render neutral `unknown`, never a definite tone.
 *
 * The defect this replaces: the detail page carried its own local mapping whose
 * `EndorseStatus` type omitted `unknown` entirely, so every unrecognised or
 * absent status fell through to `continuous`, and any non-empty event set
 * lacking the exact spellings `failed`/`rejected` was summarised as a green
 * "complete". `SpineEvent.status` is `string | null`, so an absent status is a
 * REAL input — the same page already renders those rows as "—" while the
 * summary above them claimed the trace had completed.
 */

import type { TraceEndorseVariant } from "./trace-endorse-status.ts";
import { traceEventEndorseStatus } from "./trace-endorse-status.ts";

/** The subset of a spine event this module needs. */
export interface TraceEventStatus {
  status: string | null;
}

/** One event uses the audit timeline vocabulary, including detail-only statuses. */
export function eventEndorseStatus(status: string | null): TraceEndorseVariant {
  return traceEventEndorseStatus(status);
}

export interface TraceOverall {
  label: string;
  status: TraceEndorseVariant;
}

/**
 * The whole-trace summary badge.
 *
 * Ranked worst-honest-first, and "complete" is now a CLAIM that must be earned:
 * it requires every event to have reached a recognised terminal success. A
 * trace holding any unknown or still-open event is reported as such, because
 * the console cannot see that it finished. Reporting an unfinished or
 * unreadable timeline as a green "complete" is the fabricated-green defect —
 * a REFUSED answer and a FABRICATED one are equally bad, so this returns a
 * neutral `unknown` rather than either guessing or going silent.
 */
export function traceOverall(events: readonly TraceEventStatus[]): TraceOverall {
  if (events.length === 0) {
    return { label: "empty", status: "unknown" };
  }
  const variants = events.map((event) => eventEndorseStatus(event.status));
  if (variants.includes("denied")) {
    return { label: "has failures", status: "denied" };
  }

  const unreadable = variants.filter((variant) => variant === "unknown").length;
  if (unreadable > 0) {
    return {
      label: unreadable === events.length ? "status unknown" : "partly unknown",
      status: "unknown",
    };
  }

  if (variants.every((variant) => variant === "active")) {
    return { label: "complete", status: "active" };
  }
  return { label: "in progress", status: "continuous" };
}
