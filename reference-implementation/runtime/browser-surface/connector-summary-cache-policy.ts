// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EphemeralBrowserRuntimeProjection } from "./ephemeral-health-projection.ts";

export interface ConnectorSummaryCacheValue {
  readonly connection_health: {
    readonly ephemeral_browser_runtime: EphemeralBrowserRuntimeProjection | null;
  };
}

/**
 * No `freshUntil`/`staleUntil`/`value` fields: the central observation
 * barrier (`reconcileDirtyConnectorSummaryEvidence`, called by every
 * `listConnectorSummaries`/`getConnectorSummaryForRoute` caller before this
 * decision runs) already guarantees each computation reflects canonical
 * state, so a time-relative cached verdict can never be more current than a
 * fresh compute — only equal to it or stale. Retaining a fresh/stale value
 * window on top of that barrier would let a pre-repair verdict bypass it,
 * which design.md's "Central consumer and cache boundary" explicitly
 * forbids. `promise` is the only state worth keeping: in-flight coalescing
 * so N concurrent callers share one compute rather than issuing N barrier
 * passes + N syntheses.
 * Spec: openspec/changes/reconcile-active-summary-evidence/design.md
 */
export interface ConnectorSummaryCacheEntry<T extends ConnectorSummaryCacheValue> {
  readonly generation: number;
  readonly promise?: Promise<T[]>;
}

export type ConnectorSummaryCacheDecision = "await_refresh" | "compute";

/**
 * Pure in-flight-coalescing decision: `await_refresh` when a compute for
 * this key is already running, `compute` otherwise. Never returns a
 * time-relative "still fresh" verdict — every call recomputes (which itself
 * re-runs the barrier), so no pre-repair value can be served.
 */
export function decideConnectorSummariesCacheRead<T extends ConnectorSummaryCacheValue>(
  entry: ConnectorSummaryCacheEntry<T> | undefined
): ConnectorSummaryCacheDecision {
  return entry?.promise ? "await_refresh" : "compute";
}
