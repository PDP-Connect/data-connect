// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Runs the automatic connector updater on a timer, reading syncs from the run tables. */
import { createAutoUpdater, previousSucceededPerSource, type SettledRun } from "./connector-install/auto-updater.ts";
import type { ConnectorInstallService } from "./connector-install/index.ts";
import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import { getDefaultSchedulerStore } from "./stores/scheduler-store.ts";

/** First look a little after start (catalog reads and restores go first), then every half hour. A round checks the catalog (kept for five minutes) and
 * settles pending first-sync checks; it fetches a manifest only for a release it has not classified. */
const FIRST_ROUND_DELAY_MS = 5 * 60_000;
const ROUND_INTERVAL_MS = 30 * 60_000;


/** Whether any source of the connector has a sync admitted or running (an active-run row). The uninstall guard asks the same. */
export async function connectorHasActiveRun(connectorId: string): Promise<boolean> {
  return (await getDefaultSchedulerStore().listActiveRuns()).some((run) => run.connector_id === connectorId);
}

interface RunRow {
  connector_instance_id: string;
  /** Selected so the read names the owner column: an update is install-wide, so a failed first sync of anyone's connection counts. */
  owner_subject_id?: string | null;
  error: string | null;
  failure_reason: string | null;
  run_id: string | null;
  started_at: string;
  status: string;
  terminal_reason: string | null;
}

/**
 * Failures that say nothing about the code that ran: the launch was refused or cancelled before the connector
 * started. They are not evidence for or against a version.
 */


/** Earliest eligible post-swap run, latest pre-swap run, or latest success per source. */
export async function settledRunsOfConnector(
  connectorId: string,
  sinceIso: string | null,
  selection?: { readonly before?: string; readonly latestSuccess?: boolean }
): Promise<readonly SettledRun[]> {
  const pg = isPostgresStorageBackend();
  const timestamp = pg ? "rh.started_at::timestamptz" : "julianday(rh.started_at)";
  const before = selection?.before ?? null;
  const direction = sinceIso === null || selection?.latestSuccess ? "DESC" : "ASC";
  // Filter non-evidence before ranking so an aborted launch cannot hide a first real sync.
  const reason = "LOWER(COALESCE(rh.failure_reason,'') || ' ' || COALESCE(rh.terminal_reason,'') || ' ' || COALESCE(rh.error,''))";
  const excluded = [
    // A provably post-swap missing/broken install is evidence against the active digest,
    // even though its first sync could not launch. Do not use it as a pre-swap baseline.
    ...(sinceIso === null ? ["connector_install_invalid", "connector_not_installed"] : []),
    "run_cancelled_before_launch", "owner_cancelled", "implementation changed before launch",
  ].map((value) => `${pg ? "strpos" : "instr"}(${reason}, '${value}') = 0`).join(" AND ");
  // Node SQLite's statement API binds anonymous ? arguments positionally. Use each exactly once
  // and reuse the normalized bounds through names in SQL, not numbered SQLite placeholders.
  const input = pg ? "$1::text, $2::timestamptz, $3::timestamptz" : "?, julianday(?), julianday(?)";
  const sql = `WITH bounds(connector_id, from_time, before_time) AS (SELECT ${input}), ranked AS (
    SELECT rh.connector_instance_id, ci.owner_subject_id, rh.run_id, ${pg ? "rh.started_at::text" : "rh.started_at"} AS started_at, rh.status,
           ${timestamp} AS sort_time, rh.id AS history_id,
           ROW_NUMBER() OVER (PARTITION BY rh.connector_instance_id ORDER BY ${timestamp} ${direction}, rh.id ${direction}) AS rank
    FROM run_history rh JOIN connector_instances ci ON ci.connector_instance_id = rh.connector_instance_id
    CROSS JOIN bounds b
    WHERE rh.connector_id = b.connector_id AND ${timestamp} IS NOT NULL
      AND (b.from_time IS NULL OR ${timestamp} >= b.from_time)
      AND (b.before_time IS NULL OR ${timestamp} < b.before_time)
      AND (rh.status = 'succeeded' ${selection?.latestSuccess ? "" : `OR (rh.status = 'failed' AND ${excluded})`})
  )
  SELECT connector_instance_id, owner_subject_id, run_id, started_at, status FROM ranked WHERE rank = 1
  ORDER BY sort_time ASC, history_id ASC`;
  const rows = pg
    ? (await postgresQuery<RunRow>(sql, [connectorId, sinceIso, before])).rows
    : getDb().prepare(sql).all<RunRow>(connectorId, sinceIso, before);
  return rows.flatMap((row) => {
    const startedAt = new Date(row.started_at);
    if (Number.isNaN(startedAt.getTime())) return [];
    // The query above returns only succeeded and failed runs.
    return [{ runId: row.run_id, sourceId: row.connector_instance_id, startedAt: startedAt.toISOString(), status: row.status === "succeeded" ? "succeeded" : "failed" }];
  });
}

/** Per source: did its newest settled sync before now succeed. The installer reads this inside the fence that starts an unattended swap. */
export async function previousSyncsOfConnector(connectorId: string): Promise<Record<string, boolean>> {
  return previousSucceededPerSource(await settledRunsOfConnector(connectorId, null, { before: new Date().toISOString() }));
}

/** The people who own these sources (connector instances). */
export async function ownersOfSources(sourceIds: readonly string[]): Promise<readonly string[]> {
  if (sourceIds.length === 0) return [];
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery<{ owner_subject_id: string | null }>(
      "SELECT DISTINCT owner_subject_id FROM connector_instances WHERE connector_instance_id = ANY($1::text[])",
      [[...sourceIds]]
    );
    return rows.flatMap((row) => (row.owner_subject_id ? [row.owner_subject_id] : []));
  }
  const marks = sourceIds.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(`SELECT DISTINCT owner_subject_id FROM connector_instances WHERE connector_instance_id IN (${marks})`)
    .all<{ owner_subject_id: string | null }>(...sourceIds);
  return rows.flatMap((row) => (row.owner_subject_id ? [row.owner_subject_id] : []));
}

export function startConnectorAutoUpdates(
  service: ConnectorInstallService,
  options: {
    readonly onChanged?: () => void;
    readonly onError?: (error: unknown) => void;
  } = {}
): () => void {
  const state = service.autoUpdateState;
  const rollback = service.rollbackToPrevious;
  const reconcile = service.reconcileAutoUpdate;
  if (!state || !rollback || !reconcile || !service.catalogView || !service.resolveManifestFromCatalog) return () => undefined;
  const { catalogView, resolveManifestFromCatalog } = service;
  const updater = createAutoUpdater({
    candidateManifest: (connectorId, digest) => resolveManifestFromCatalog(connectorId, digest),
    catalog: () => catalogView(),
    installed: () => service.status(),
    onChanged: () => options.onChanged?.(),
    ownersOfSources,
    reconcile,
    rollback,
    settledRuns: settledRunsOfConnector,
    state,
    update: async (connectorId, expectDigest, unattended) => {
      const installed = await service.update(connectorId, { expectDigest, unattended });
      options.onChanged?.();
      return installed;
    },
  });
  let running = false;
  const round = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await updater.runOnce();
    } catch (error) {
      options.onError?.(error);
    } finally {
      running = false;
    }
  };
  // A swap a stopped process left half done is settled at start, not five minutes later.
  void reconcile().then(() => options.onChanged?.(), (error) => options.onError?.(error));
  const first = setTimeout(() => void round(), FIRST_ROUND_DELAY_MS);
  const every = setInterval(() => void round(), ROUND_INTERVAL_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
