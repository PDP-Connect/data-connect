// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption } from "@pdpp/brand-react";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { type StreamCollectionFacts, streamOwnerActionCueNeeded } from "../../lib/collection-report.ts";

/**
 * Per-stream collection facts rendered under a stream row on the connector
 * detail page. Surfaces the reference's derived Collection Report
 * (`define-connector-progress-evidence-contract`) so an operator sees, per
 * stream, whether the last run's coverage is complete / resuming / won't
 * backfill, what the next run will do, and the objective collected count —
 * not just a record total.
 *
 * Honest-by-default (the formatter enforces it): an unknown considered
 * denominator never renders a fabricated fraction. These facts stay plain and
 * folded under Details so the stream list remains a short list of kinds.
 *
 * Renders `null` when there is nothing to say (no entry for this stream), so a
 * reference predating the field — or a stream with no report entry — leaves the
 * row exactly as it was.
 */
export function StreamCollectionFactsLine({
  facts,
  gapReason = null,
  label = null,
  ownerActionAvailable = true,
}: {
  facts: StreamCollectionFacts | null;
  /** The person's name for this kind of record, so each block says what it is about. */
  label?: string | null;
  /** Server copy for why this kind is missing data; shown as its own sentence after the pending-gap count. */
  gapReason?: string | null;
  ownerActionAvailable?: boolean;
}) {
  if (!facts) {
    return null;
  }
  const { coverage, disposition, countsLabel, countsTitle, pendingDetailGaps, pendingDetailGapsLabel, skipLabel } =
    facts;
  return (
    <div className="mt-2 flex flex-col gap-1 border-t border-border pt-2" data-stream={facts.stream} data-testid="stream-collection-facts">
      {label ? <Caption as="h3" className="text-foreground" data-testid="stream-collection-facts-label">{label}</Caption> : null}
      <Caption as="p" className="text-muted-foreground" data-testid="stream-coverage-fact" title={coverage.title}>
        {coverage.dimension.toLowerCase() === "coverage" ? "Records" : coverage.dimension}: {coverage.value}
      </Caption>

      {disposition ? (
        <Caption
          className="text-muted-foreground"
          data-disposition={disposition.value}
          data-testid="stream-forward-disposition"
          title={disposition.title}
        >
          Next sync: {disposition.label}
          {streamOwnerActionCueNeeded(disposition, ownerActionAvailable) ? (
            <span className="ml-1 text-muted-foreground">({NEEDS_YOU})</span>
          ) : null}
        </Caption>
      ) : null}

      {countsLabel ? (
        <Caption
          className="text-muted-foreground tabular-nums"
          data-testid="stream-collected-counts"
          title={countsTitle}
        >
          {countsLabel}
        </Caption>
      ) : null}

      {pendingDetailGaps > 0 ? (
        <Caption
          className="text-muted-foreground tabular-nums"
          data-testid="stream-pending-gaps"
          title={
            facts.pendingDetailGapsIsFloor
              ? "Recoverable detail gaps from a bounded read; there may be more beyond this count. Records already collected stay valid."
              : "Recoverable detail gaps the next sync is expected to fill. Records already collected stay valid."
          }
        >
          {pendingDetailGapsLabel ?? "pending gaps"}
          {gapReason ? (
            <span className="block" data-testid="stream-gap-reason">
              {gapReason}
            </span>
          ) : null}
        </Caption>
      ) : null}

      {skipLabel ? (
        <Caption
          className="text-muted-foreground"
          data-testid="stream-skip-label"
          title="The system reported this type of data as skipped on the last sync."
        >
          {skipLabel}
        </Caption>
      ) : null}
    </div>
  );
}


