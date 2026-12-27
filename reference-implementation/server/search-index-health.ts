// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the owner should be told about search, in one of four states. The
 * wire `index.state` ("built" | "building" | "stale") stays as it is for the
 * public metadata; this is the owner-facing reading of the same facts plus
 * the cause, so "stale" no longer covers a rebuild that is moving, sources
 * that are stuck, and a broken setup alike.
 */

import type { SearchIndexBacklogRow } from "./stores/search-index-dirty-store.ts";
import { zoneStoredUtcTimestamp } from "./utc-timestamp.ts";

/** A rebuild that wrote progress within this long is still moving. */
export const BACKFILL_PROGRESS_FRESH_MS = 15 * 60 * 1000;

/**
 * Why a group failed, as a small closed set. Stored failure messages are free
 * text from providers and the server and may hold paths, URLs or tokens, so
 * the owner never sees them: a message is matched against the patterns below
 * and only the category's own sentence leaves this module.
 */
export type SearchFailureCategory = "no_model" | "model_unavailable" | "connector_description" | "storage" | "unexpected";

export const SEARCH_FAILURE_REASONS: Readonly<Record<SearchFailureCategory, string>> = {
  connector_description: "the connector's description could not be read",
  model_unavailable: "the search model did not respond",
  no_model: "no search model is set up",
  storage: "the database could not be written",
  unexpected: "an unexpected error",
};

const NO_MODEL = /no semantic backend|semantic backend changed|semantic_fields is declared/i;
const CONNECTOR_DESCRIPTION = /manifest/i;
const STORAGE = /sqlite|postgres|database|ENOSPC|disk|locked|constraint/i;
const MODEL_UNAVAILABLE = /embed|model|timeout|timed out|ETIMEDOUT|ECONN|ENOTFOUND|fetch failed|unavailable|\b5\d\d\b/i;

export function categorizeFailure(message: string): SearchFailureCategory {
  if (NO_MODEL.test(message)) return "no_model";
  if (CONNECTOR_DESCRIPTION.test(message)) return "connector_description";
  if (STORAGE.test(message)) return "storage";
  if (MODEL_UNAVAILABLE.test(message)) return "model_unavailable";
  return "unexpected";
}

/** A failure category and the time it was recorded. */
export interface SearchFailureReason {
  readonly at: string;
  readonly category: SearchFailureCategory;
}

export type SearchIndexHealth =
  | { readonly kind: "ok" }
  /** A rebuild is running and moving, or ran a moment ago. Nothing to do. */
  | { readonly kind: "catching_up" }
  /**
   * Some sources' records are not reaching search. `connector_ids` is empty
   * (and the counts are 0) when only a rebuild that stopped moving explains it.
   * `failed_groups` failed repeatedly; `parked_groups` the operator parked.
   * `last_reason` is the latest failure across all sources, as a category.
   */
  | {
      readonly kind: "behind";
      readonly connector_ids: readonly string[];
      readonly failed_groups: number;
      readonly last_reason: SearchFailureReason | null;
      readonly parked_groups: number;
      readonly source_failures: readonly {
        readonly connector_id: string;
        readonly last_reason: SearchFailureReason | null;
        readonly parked: boolean;
      }[];
    }
  /** The search setup itself does not match: no embedding backend, or the stored index was built by another model. */
  | { readonly kind: "broken"; readonly cause: "no_backend" }
  /** `detail` says what differs, e.g. "built with a-model, now using b-model". */
  | { readonly kind: "broken"; readonly cause: "profile_mismatch"; readonly detail: string };

export interface SearchIndexHealthFacts {
  readonly backendConfigured: boolean;
  /** Last movement of a rebuild running in this process, ISO; null when none is running here. */
  readonly backfillUpdatedAt: string | null;
  /**
   * Dirty scopes ("groups") per connector: waiting, failing repeatedly, parked.
   * Without a backend: only scopes whose words are not proven.
   */
  readonly backlog: readonly SearchIndexBacklogRow[];
  readonly now: Date;
  /** What differs between the stored index and the configured model, in plain words; null when they match. */
  readonly profileMismatch: string | null;
  /** Latest write to an interrupted-rebuild progress row, ISO; null when there is none. */
  readonly progressUpdatedAt: string | null;
}

/** Written within the window and not ahead of the clock: a future stamp (clock skew) is not movement. */
function movedRecently(value: string | null, now: Date): boolean {
  if (value === null) return false;
  const age = now.getTime() - Date.parse(zoneStoredUtcTimestamp(value));
  return Number.isFinite(age) && age >= 0 && age <= BACKFILL_PROGRESS_FRESH_MS;
}

/** Latest failure by recorded time across sources; ties go to the lowest connector id. */
function latestFailureReason(rows: Extract<SearchIndexHealth, { kind: "behind" }>["source_failures"]): SearchFailureReason | null {
  let best: (typeof rows)[number] | undefined;
  for (const row of rows) {
    if (!row.last_reason) continue;
    const bestAt = best?.last_reason?.at;
    if (!bestAt || row.last_reason.at > bestAt || (row.last_reason.at === bestAt && best && row.connector_id < best.connector_id)) {
      best = row;
    }
  }
  return best?.last_reason ?? null;
}

function failedOrParked(row: SearchIndexBacklogRow): boolean {
  return row.failedGroups + row.parkedGroups > 0;
}

export function classifySearchIndexHealth(facts: SearchIndexHealthFacts): SearchIndexHealth {
  // A rebuild running here is judged by its own clock: an interrupted rebuild's older progress row must not make it look alive.
  const live = facts.backfillUpdatedAt !== null;
  const moving = movedRecently(live ? facts.backfillUpdatedAt : facts.progressUpdatedAt, facts.now);
  // Movement elsewhere does not unblock a stuck source, so blocked sources are named even while a rebuild moves.
  const blockedRows = facts.backlog.filter(
    (row) =>
      failedOrParked(row) &&
      // The missing model is the owner's normal state then, not a failure of the words.
      (facts.backendConfigured || row.parkedGroups > 0 || row.lastError === null || categorizeFailure(row.lastError) !== "no_model")
  );
  const blocked = blockedRows.length > 0;
  if (!(facts.backendConfigured || blocked)) return { cause: "no_backend", kind: "broken" };
  if (live && moving && !blocked) return { kind: "catching_up" };
  if (facts.profileMismatch !== null) return { cause: "profile_mismatch", detail: facts.profileMismatch, kind: "broken" };
  if (blocked) {
    const sourceFailures = blockedRows.map((row) => ({
      connector_id: row.connectorId,
      last_reason: row.failedGroups > 0 && row.lastError !== null && row.lastErrorAt !== null
        ? { at: row.lastErrorAt, category: categorizeFailure(row.lastError) }
        : null,
      parked: row.parkedGroups > 0,
    }));
    return {
      connector_ids: blockedRows.map((row) => row.connectorId),
      failed_groups: blockedRows.reduce((sum, row) => sum + row.failedGroups, 0),
      kind: "behind",
      last_reason: latestFailureReason(sourceFailures),
      parked_groups: blockedRows.reduce((sum, row) => sum + row.parkedGroups, 0),
      source_failures: sourceFailures,
    };
  }
  if (live || facts.progressUpdatedAt !== null) {
    return moving ? { kind: "catching_up" } : { connector_ids: [], failed_groups: 0, kind: "behind", last_reason: null, parked_groups: 0, source_failures: [] };
  }
  // Records written and not yet indexed, none failing: search is working through them.
  return facts.backlog.length > 0 ? { kind: "catching_up" } : { kind: "ok" };
}
