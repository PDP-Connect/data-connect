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
  /** A rebuild is running and moving, or ran a moment ago. Nothing to do. */
  | { readonly kind: "catching_up" }
  /** Some sources' records are not reaching search. `connector_ids` is empty when only a rebuild that stopped moving explains it. */
  | { readonly kind: "behind"; readonly connector_ids: readonly string[] }
  /** The search setup itself does not match: no embedding backend, or the stored index was built by another model. */
  | { readonly kind: "broken"; readonly cause: "no_backend" | "profile_mismatch" };

export interface SearchIndexHealthFacts {
  readonly backendConfigured: boolean;
  /** Last movement of a rebuild running in this process, ISO; null when none is running here. */
  readonly backfillUpdatedAt: string | null;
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

/** Written within the window and not ahead of the clock: a future stamp (clock skew) is not movement. */
function movedRecently(value: string | null, now: Date): boolean {
  if (value === null) return false;
  const age = now.getTime() - storedInstantMs(value);
  return Number.isFinite(age) && age >= 0 && age <= BACKFILL_PROGRESS_FRESH_MS;
}

export function classifySearchIndexHealth(facts: SearchIndexHealthFacts): SearchIndexHealth {
  if (!facts.backendConfigured) return { cause: "no_backend", kind: "broken" };
  // A rebuild running here is judged by its own clock: an interrupted rebuild's older progress row must not make it look alive.
  const live = facts.backfillUpdatedAt !== null;
  const moving = movedRecently(live ? facts.backfillUpdatedAt : facts.progressUpdatedAt, facts.now);
  // Movement elsewhere does not unblock a stuck source, so blocked sources are named even while a rebuild moves.
  const blocked = facts.blockedConnectorIds.length > 0;
  if (live && moving && !blocked) return { kind: "catching_up" };
  if (facts.profileMismatch) return { cause: "profile_mismatch", kind: "broken" };
  if (blocked) return { connector_ids: facts.blockedConnectorIds, kind: "behind" };
  if (live || facts.progressUpdatedAt !== null) {
    return moving ? { kind: "catching_up" } : { connector_ids: [], kind: "behind" };
  }
  return { kind: "ok" };
}
