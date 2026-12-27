// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getLatestConnectorRunSummaryBefore, type ReadStreamScope, type RunPageReader, sharedRunPages } from "./connector-run-evidence.ts";
import { RS_FRESHNESS_GRANULARITY_SECONDS } from "./metadata.ts";
import type { PersonScope } from "./person-scope.ts";
import { PostgresStatementTimeoutError } from "./postgres-storage.ts";

/**
 * The `freshness` array Core (Section 8, "Freshness metadata") lets a resource server attach to stream
 * listings and stream metadata: one entry per authorized instance, `{ instance_id, last_success_at }`, plus
 * `last_failure_at` for an owner token only.
 *
 * An app's `last_success_at` is cut down to a multiple of the granularity the metadata document declares, and
 * a success is not shown until the interval holding it has ended (a success at 10:17 shows as 10:00 from 11:00
 * on; before then the entry shows the newest success of an interval that has ended, or null).
 *
 * Only a collection that could touch what the reader sees counts: its stream, and for an app the records and the time
 * window of its grant. A collection of another stream changes nothing here.
 */

export interface RsFreshnessEntry {
  instance_id: string;
  last_success_at: string | null;
  /** Owner token only. */
  last_failure_at?: string | null;
}

export type RsFreshnessAudience = "client" | "owner";

/** Start of the interval that contains `nowMs`: everything before it belongs to an interval that has ended. */
export function openIntervalStartMs(nowMs: number, granularitySeconds = RS_FRESHNESS_GRANULARITY_SECONDS): number {
  const step = granularitySeconds * 1000;
  return Math.floor(nowMs / step) * step;
}

/** A success time cut down to the start of its interval, in UTC. */
export function truncateToGranularity(isoTime: string, granularitySeconds = RS_FRESHNESS_GRANULARITY_SECONDS): string | null {
  const time = Date.parse(isoTime);
  if (!Number.isFinite(time)) return null;
  const step = granularitySeconds * 1000;
  return new Date(Math.floor(time / step) * step).toISOString();
}

export interface ReadRsFreshnessInput {
  audience: RsFreshnessAudience;
  connectorId: string | null | undefined;
  /** Stored instance ids (the caller maps them to the handle the audience sees). */
  instanceIds: readonly string[];
  now?: number;
  /** Whose runs count. Null (no person resolved) shows no run evidence at all. */
  person: PersonScope | null;
  /** Reads the pages of runs. An answer about several streams gives all of them the same `sharedRunPages()`. */
  runs?: RunPageReader;
  /** The stream the entries are for, with the bounds of the app's grant on it. */
  stream: ReadStreamScope;
}

/** The bounds an app's grant puts on a stream, from its stream entry. */
export function grantReadScope(name: string, entry: unknown): ReadStreamScope {
  const { resources, time_constraint: time } = (entry ?? {}) as {
    resources?: readonly string[] | null;
    time_constraint?: { since?: string | null; until?: string | null } | null;
  };
  return { name, resources: resources ?? null, since: time?.since ?? null, until: time?.until ?? null };
}

function newestRun(runs: readonly ({ last_at: string } | null)[]): { last_at: string } | null {
  let newest: { last_at: string } | null = null;
  for (const run of runs) {
    if (run && (!newest || Date.parse(run.last_at) > Date.parse(newest.last_at))) {
      newest = run;
    }
  }
  return newest;
}

/** A read that hit its time limit answers unknown (null), like any other time that cannot be told. */
async function orUnknown<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof PostgresStatementTimeoutError) {
      return null;
    }
    throw err;
  }
}

/** One entry for each instance, once. No instance means no entry. */
export async function readRsFreshness(input: ReadRsFreshnessInput): Promise<RsFreshnessEntry[]> {
  const nowMs = input.now ?? Date.now();
  const ids = [...new Set(input.instanceIds)];
  const runs = input.runs ?? sharedRunPages();
  return Promise.all(
    ids.map(async (instanceId): Promise<RsFreshnessEntry> => {
      if (!(input.person && input.connectorId)) {
        return input.audience === "owner"
          ? { instance_id: instanceId, last_failure_at: null, last_success_at: null }
          : { instance_id: instanceId, last_success_at: null };
      }
      if (input.audience === "client") {
        const success = await orUnknown(
          getLatestConnectorRunSummaryBefore(
            input.connectorId,
            input.person,
            "succeeded",
            instanceId,
            openIntervalStartMs(nowMs),
            input.stream,
            runs
          )
        );
        return { instance_id: instanceId, last_success_at: success ? truncateToGranularity(success.last_at) : null };
      }
      const { connectorId, person } = input;
      const latest = (status: string) =>
        getLatestConnectorRunSummaryBefore(connectorId, person, status, instanceId, Number.POSITIVE_INFINITY, input.stream, runs);
      // Core "Freshness metadata": "A failed operation is one that ended without success." A run that failed, was
      // cancelled, or was closed unfinished (abandoned) ended without success (the same three the sync timeline calls
      // unsuccessful, run-status.ts); a skipped run never started, so it is not a failure.
      // The three are one answer: with one of them unknown, the newest of the others could be an older time than the
      // true one, so the failure time is unknown too.
      const [success, failure] = await Promise.all([
        orUnknown(latest("succeeded")),
        orUnknown(Promise.all([latest("failed"), latest("cancelled"), latest("abandoned")]).then(newestRun)),
      ]);
      return {
        instance_id: instanceId,
        last_failure_at: failure ? new Date(Date.parse(failure.last_at)).toISOString() : null,
        last_success_at: success ? new Date(Date.parse(success.last_at)).toISOString() : null,
      };
    })
  );
}
