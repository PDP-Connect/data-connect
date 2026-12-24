// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Record-attribution consistency check, run after each start.
 *
 * Standing principle P1: no data known to the system may be invisible in the
 * UI. A live (`NOT deleted`) record whose `connector_instance_id` has NO
 * `connector_instances` row has no owner on record. What reads return it
 * depends on the server:
 *
 * - On a server that has had people (two or more `people` rows), it belongs to
 *   no one and every read returns it to no one, the administrator included: a
 *   person's pages and counts read only the connections that person owns
 *   (`sqlitePersonConnectionFilter` / `postgresPersonConnectionFilter` in
 *   server/person-scope.ts), and an app's or assistant's grant reaches only
 *   connections its person still owns (`resolveFanInBindings` in
 *   server/connection-identity.ts). It is not deleted, not archived, and not
 *   shown: it is stranded.
 * - On a server that has only ever had one person, it is that person's: their
 *   Explore pages and counts, and an app or assistant whose grant names its
 *   connection id, still return it. Reads that go through the connection row
 *   (the script token's record list, the records timeline) do not. The
 *   before-invite check gives it an owner again before anyone else can join.
 *
 * This module does not repair that state; repair is a data decision the owner
 * must approve. It makes the state LOUD at each start, because the alternative the
 * owner rejected is silence: a restart that leaves the system inconsistent
 * while reporting nothing.
 *
 * Deliberately read-only. It runs `SELECT`s and returns a summary. It never
 * deletes, reassociates, or mutates a record — so it is safe to run on every
 * start, on a database whose disposition has not yet been decided. It runs after
 * the server answers: it can take minutes, and only a log line comes of it.
 *
 * Note on `connector_summary_evidence` pruning: the evidence engine's
 * `pruneOrphanedEvidenceComplete` deletes the summary-evidence row for an
 * instance that no longer exists. That prune touches only
 * `connector_summary_evidence` — never `records` — so it cannot destroy the
 * owner's data. It does, however, remove the last *derived* trace of the
 * stranded instance, which is precisely why the underlying `records` rows
 * need this independent check rather than relying on evidence surviving.
 */

import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { SystemScope } from "../server/person-scope.ts";
import {
  listIdsWithoutConnection,
  type RecordPosition,
  readConnectionRecordPage,
} from "../server/stores/orphaned-record-store.ts";

/** One stranded connector-instance id and how much live data it holds. */
export interface OrphanedRecordGroup {
  readonly connectorInstanceId: string;
  /**
   * Which connector the stranded rows belong to, read from `records` itself
   * rather than from the `connector_instances` row that no longer exists.
   *
   * Without it the line names only opaque `cin_*` ids, so the first question
   * it provokes — *which source is this?* — cannot be answered from the log at
   * all. A group whose rows disagree on `connector_id` reports `"mixed"`,
   * which is itself a finding worth seeing rather than a detail to average
   * away.
   */
  readonly connectorId: string;
  readonly liveRecords: number;
  readonly streams: number;
}

/** Outcome of the attribution check. */
export interface OrphanedRecordCheckResult {
  /**
   * The stranded groups, largest first, capped at {@link ORPHAN_REPORT_LIMIT}
   * so a pathological database cannot produce an unbounded log line.
   */
  readonly groups: readonly OrphanedRecordGroup[];
  /**
   * Distinct `connector_instance_id` values that have at least one live
   * record but no `connector_instances` row.
   */
  readonly orphanedInstanceCount: number;
  /** Total live (`NOT deleted`) records across those instances. */
  readonly orphanedRecordCount: number;
  /** True when `groups` was truncated by the cap. */
  readonly truncated: boolean;
}

/**
 * Cap on how many stranded groups are itemised. The aggregate counts above
 * are always exact and unaffected by this cap — only the itemised list is
 * bounded.
 */
export const ORPHAN_REPORT_LIMIT = 20;

export interface OrphanCheckOptions {
  /** How many records one statement reads. */
  readonly pageRows?: number;
  readonly pause?: (milliseconds: number, value?: undefined, options?: { signal?: AbortSignal | undefined }) => Promise<unknown>;
  /** Stops the check between two statements, and ends the pause after one. */
  readonly signal?: AbortSignal;
}

const PAGE_ROWS = 2000;
const MIN_PAUSE_MS = 10;

/**
 * Find live records whose owning connection no longer exists.
 *
 * Read-only. Returns exact aggregate totals plus a bounded itemised list. It
 * runs while people use the server, so each statement is short and is followed
 * by a pause at least as long.
 */
export async function findOrphanedRecords(
  scope: SystemScope,
  limit: number = ORPHAN_REPORT_LIMIT,
  { pageRows = PAGE_ROWS, pause = delay, signal }: OrphanCheckOptions = {}
): Promise<OrphanedRecordCheckResult> {
  const paced = async <Row>(read: () => Promise<Row[]>): Promise<Row[]> => {
    signal?.throwIfAborted();
    const started = performance.now();
    const rows = await read();
    await pause(Math.max(MIN_PAUSE_MS, performance.now() - started), undefined, { signal });
    return rows;
  };

  const all: OrphanedRecordGroup[] = [];
  for (const id of await paced(() => listIdsWithoutConnection(scope))) {
    const connectors = new Set<string>();
    const streams = new Set<string>();
    let liveRecords = 0;
    let last: RecordPosition | undefined = { record_key: "", stream: "" };
    while (last) {
      const after: RecordPosition = last;
      // biome-ignore lint/performance/noAwaitInLoops: one page at a time, each from where the one before it ended.
      const page = await paced(() => readConnectionRecordPage(scope, id, after, pageRows));
      // `NOT deleted` is the same liveness predicate the owner-facing record reads use.
      for (const row of page.filter(({ deleted }) => !deleted)) {
        connectors.add(row.connector_id);
        streams.add(row.stream);
        liveRecords += 1;
      }
      last = page.length < pageRows ? undefined : page.at(-1);
    }
    if (liveRecords > 0) {
      const [connectorId = "unknown", another] = connectors;
      all.push({
        connectorId: another === undefined ? connectorId : "mixed",
        connectorInstanceId: id,
        liveRecords,
        streams: streams.size,
      });
    }
  }

  // Largest first; the ids arrive in order, so equal groups keep it.
  const groups = all.toSorted((a, b) => b.liveRecords - a.liveRecords).slice(0, limit);
  return {
    groups,
    orphanedInstanceCount: all.length,
    orphanedRecordCount: all.reduce((sum, group) => sum + group.liveRecords, 0),
    truncated: all.length > groups.length,
  };
}

/** Minimal logger shape this check needs — matches the server's pino logger. */
export interface OrphanCheckLogger {
  error: (obj: Record<string, unknown>, msg: string) => void;
  info: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * Run the check and report it.
 *
 * Reported at `error` level, not `warn`: stranded records are a standing
 * violation of P1 that no automatic process will resolve, so this must not
 * sit in a severity band operators routinely filter out. A clean database
 * logs a single `info` line — the check is never silent about having run,
 * because "no output" is indistinguishable from "check did not execute".
 *
 * Never throws. Stranded records are a pre-existing data condition, and the
 * server already answers when this runs. A failure of the check ITSELF (a broken
 * query, an unreachable database) is logged as an error. Null when the check did
 * not finish.
 */
export async function checkOrphanedRecords(
  scope: SystemScope,
  logger: OrphanCheckLogger,
  options: OrphanCheckOptions = {}
): Promise<OrphanedRecordCheckResult | null> {
  let result: OrphanedRecordCheckResult;
  try {
    result = await findOrphanedRecords(scope, ORPHAN_REPORT_LIMIT, options);
  } catch (error) {
    if (!options.signal?.aborted) {
      logger.error({ err: error }, "record-attribution check did not finish; it runs again at the next start");
    }
    return null;
  }

  if (result.orphanedRecordCount === 0) {
    logger.info({ orphaned_records: 0 }, "record-attribution check: every live record has an owning connection");
    return result;
  }

  logger.error(
    {
      groups: result.groups.map((group) => ({
        connector_id: group.connectorId,
        connector_instance_id: group.connectorInstanceId,
        live_records: group.liveRecords,
        streams: group.streams,
      })),
      // Which sources are affected, deduped. The itemised `groups` list is
      // capped, so on a database with many strands this is the only field that
      // still answers "which of my sources is this about?" without arithmetic.
      orphaned_connectors: [...new Set(result.groups.map((group) => group.connectorId))].sort(),
      orphaned_instances: result.orphanedInstanceCount,
      orphaned_records: result.orphanedRecordCount,
      truncated: result.truncated,
    },
    "record-attribution check: live records reference a connection that no longer exists — this data is not visible on any owner surface"
  );

  return result;
}
