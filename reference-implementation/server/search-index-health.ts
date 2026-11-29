// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the owner should be told about search, in one of four states. The
 * wire `index.state` ("built" | "building" | "stale") stays as it is for the
 * public metadata; this is the owner-facing reading of the same facts plus
 * the cause, so "stale" no longer covers a rebuild that is moving, sources
 * that are stuck, and a broken setup alike.
 */

/** A rebuild that wrote progress within this long is still moving. */
export const BACKFILL_PROGRESS_FRESH_MS = 15 * 60 * 1000;

export type SearchIndexHealth =
  | { readonly kind: "ok" }
  /** A rebuild is running, or ran a moment ago. Nothing to do. */
  | { readonly kind: "catching_up" }
  /** Some sources' records are not reaching search. `connector_ids` is empty when only an interrupted rebuild explains it. */
  | { readonly kind: "behind"; readonly connector_ids: readonly string[] }
  /** The search setup itself does not match: no embedding backend, or the stored index was built by another model. */
  | { readonly kind: "broken"; readonly cause: "no_backend" | "profile_mismatch" };

export interface SearchIndexHealthFacts {
  readonly backendConfigured: boolean;
  readonly backfillActive: boolean;
  /** Connector ids with a dirty scope that is parked, legacy-delayed or failing repeatedly. */
  readonly blockedConnectorIds: readonly string[];
  readonly now: Date;
  readonly profileMismatch: boolean;
  /** Latest write to an interrupted-rebuild progress row, ISO; null when there is none. */
  readonly progressUpdatedAt: string | null;
}

/** SQLite's `datetime('now')` is UTC without a zone ("2026-11-29 10:00:00"); ISO strings pass through. */
function storedInstantMs(value: string): number {
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(" ", "T")}Z` : value);
}

export function classifySearchIndexHealth(facts: SearchIndexHealthFacts): SearchIndexHealth {
  if (!facts.backendConfigured) return { cause: "no_backend", kind: "broken" };
  if (facts.backfillActive) return { kind: "catching_up" };
  if (facts.profileMismatch) return { cause: "profile_mismatch", kind: "broken" };
  const progressAge = facts.progressUpdatedAt === null ? null : facts.now.getTime() - storedInstantMs(facts.progressUpdatedAt);
  const rebuildMoving = progressAge !== null && Number.isFinite(progressAge) && progressAge <= BACKFILL_PROGRESS_FRESH_MS;
  if (facts.blockedConnectorIds.length > 0) return { connector_ids: facts.blockedConnectorIds, kind: "behind" };
  if (facts.progressUpdatedAt !== null) {
    return rebuildMoving ? { kind: "catching_up" } : { connector_ids: [], kind: "behind" };
  }
  return { kind: "ok" };
}
