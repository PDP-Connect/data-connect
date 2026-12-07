// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Runs the automatic connector updater on a timer, reading syncs from the run tables. */
import { createAutoUpdater, type SettledRun } from "./connector-install/auto-updater.ts";
import type { ConnectorInstallService } from "./connector-install/index.ts";
import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import { getDefaultSchedulerStore } from "./stores/scheduler-store.ts";

/** First look a little after start (catalog reads and restores go first), then every half hour. A round checks the catalog (kept for five minutes) and
 * settles pending first-sync checks; it fetches a manifest only for a release it has not classified. */
const FIRST_ROUND_DELAY_MS = 5 * 60_000;
const ROUND_INTERVAL_MS = 30 * 60_000;
const SETTLED_RUNS_LIMIT = 500;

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
const NOT_EVIDENCE = /connector_install_invalid|connector_not_installed|run_cancelled_before_launch|owner_cancelled|implementation changed before launch/i;

/** `succeeded` (gaps included) and `failed` runs of the connector from `sinceIso`, oldest first, minus refusals before launch. Cancelled, skipped and abandoned runs say nothing about a version. */
export async function settledRunsOfConnector(connectorId: string, sinceIso: string | null): Promise<readonly SettledRun[]> {
  const toRuns = (rows: readonly RunRow[]): SettledRun[] =>
    rows.flatMap((row) => {
      if (row.status !== "succeeded" && row.status !== "failed") return [];
      if (row.status === "failed" && NOT_EVIDENCE.test(`${row.failure_reason ?? ""} ${row.terminal_reason ?? ""} ${row.error ?? ""}`)) return [];
      const startedAt = new Date(row.started_at);
      if (Number.isNaN(startedAt.getTime())) return [];
      return [{ runId: row.run_id, sourceId: row.connector_instance_id, startedAt: startedAt.toISOString(), status: row.status }];
    });
  if (isPostgresStorageBackend()) {
    const rows = await postgresQuery<RunRow>(
      `SELECT rh.connector_instance_id, rh.run_id, rh.started_at::text AS started_at, rh.status, rh.failure_reason, rh.terminal_reason, rh.error, ci.owner_subject_id
         FROM run_history rh JOIN connector_instances ci ON ci.connector_instance_id = rh.connector_instance_id
        WHERE rh.connector_id=$1 AND rh.status IN ('succeeded','failed') AND ($2::timestamptz IS NULL OR rh.started_at::timestamptz >= $2::timestamptz)
        ORDER BY rh.started_at DESC LIMIT ${SETTLED_RUNS_LIMIT}`,
      [connectorId, sinceIso]
    );
    return toRuns(rows.rows).reverse();
  }
  const rows = getDb()
    .prepare(
      `SELECT rh.connector_instance_id, rh.run_id, rh.started_at, rh.status, rh.failure_reason, rh.terminal_reason, rh.error, ci.owner_subject_id
         FROM run_history rh JOIN connector_instances ci ON ci.connector_instance_id = rh.connector_instance_id
        WHERE rh.connector_id=? AND rh.status IN ('succeeded','failed') ORDER BY rh.started_at DESC LIMIT ${SETTLED_RUNS_LIMIT}`
    )
    .all<RunRow>(connectorId);
  const sinceMs = sinceIso === null ? Number.NEGATIVE_INFINITY : Date.parse(sinceIso);
  return toRuns(rows)
    .filter((run) => Date.parse(run.startedAt) >= sinceMs)
    .reverse();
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
