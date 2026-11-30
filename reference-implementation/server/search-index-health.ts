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

/** A rebuild that wrote progress within this long is still moving. */
export const BACKFILL_PROGRESS_FRESH_MS = 15 * 60 * 1000;

const MAX_REASON_LENGTH = 120;

/**
 * A stored failure message made safe to show: first line only, no stack
 * frames, no URLs, no file paths, one line, at most 120 characters. What is
 * left is the failure's own words ("embedding service returned 503").
 */
export function shortenFailureReason(raw: string | null): string | null {
  if (raw === null) return null;
  const firstLine = raw.split("\n").find((line) => line.trim() !== "" && !/^\s*at\s/.test(line)) ?? "";
  const text = firstLine
    .replace(/https?:\/\/\S+/g, "a URL")
    .replace(/(?<![\w.])(?:file:\/\/)?(?:[A-Za-z]:\\|\/)[^\s'"`]*/g, "a file")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;
}

export type SearchIndexHealth =
  | { readonly kind: "ok" }
  /** A rebuild is running and moving, or ran a moment ago. Nothing to do. */
  | { readonly kind: "catching_up" }
  /**
   * Some sources' records are not reaching search. `connector_ids` is empty
   * (and the counts are 0) when only a rebuild that stopped moving explains it.
   * `failed_groups` failed repeatedly; `parked_groups` the operator parked.
   * `last_reason` is already shortened for the owner.
   */
  | {
      readonly kind: "behind";
      readonly connector_ids: readonly string[];
      readonly failed_groups: number;
      readonly last_reason: string | null;
      readonly parked_groups: number;
    }
  /** The search setup itself does not match: no embedding backend, or the stored index was built by another model. */
  | { readonly kind: "broken"; readonly cause: "no_backend" }
  /** `detail` says what differs, e.g. "built with a-model, now using b-model". */
  | { readonly kind: "broken"; readonly cause: "profile_mismatch"; readonly detail: string };

export interface SearchIndexHealthFacts {
  readonly backendConfigured: boolean;
  /** Last movement of a rebuild running in this process, ISO; null when none is running here. */
  readonly backfillUpdatedAt: string | null;
  /** Dirty scopes ("groups") per connector: waiting, failing repeatedly, parked. */
  readonly backlog: readonly SearchIndexBacklogRow[];
  readonly now: Date;
  /** What differs between the stored index and the configured model, in plain words; null when they match. */
  readonly profileMismatch: string | null;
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

function failedOrParked(row: SearchIndexBacklogRow): boolean {
  return row.failedGroups + row.parkedGroups > 0;
}

export function classifySearchIndexHealth(facts: SearchIndexHealthFacts): SearchIndexHealth {
  if (!facts.backendConfigured) return { cause: "no_backend", kind: "broken" };
  // A rebuild running here is judged by its own clock: an interrupted rebuild's older progress row must not make it look alive.
  const live = facts.backfillUpdatedAt !== null;
  const moving = movedRecently(live ? facts.backfillUpdatedAt : facts.progressUpdatedAt, facts.now);
  // Movement elsewhere does not unblock a stuck source, so blocked sources are named even while a rebuild moves.
  const blockedRows = facts.backlog.filter(failedOrParked);
  const blocked = blockedRows.length > 0;
  if (live && moving && !blocked) return { kind: "catching_up" };
  if (facts.profileMismatch !== null) return { cause: "profile_mismatch", detail: facts.profileMismatch, kind: "broken" };
  if (blocked) {
    return {
      connector_ids: blockedRows.map((row) => row.connectorId),
      failed_groups: blockedRows.reduce((sum, row) => sum + row.failedGroups, 0),
      kind: "behind",
      last_reason: shortenFailureReason(blockedRows.find((row) => row.lastError !== null)?.lastError ?? null),
      parked_groups: blockedRows.reduce((sum, row) => sum + row.parkedGroups, 0),
    };
  }
  if (live || facts.progressUpdatedAt !== null) {
    return moving ? { kind: "catching_up" } : { connector_ids: [], failed_groups: 0, kind: "behind", last_reason: null, parked_groups: 0 };
  }
  // Records written and not yet indexed, none failing: search is working through them.
  return facts.backlog.length > 0 ? { kind: "catching_up" } : { kind: "ok" };
}
