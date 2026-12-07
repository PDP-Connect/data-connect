// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Runs the automatic connector updater on a timer, reading syncs from the run tables. */
import { createAutoUpdater, type SettledSync } from "./connector-install/auto-updater.ts";
import type { ConnectorInstallService } from "./connector-install/index.ts";
import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";

/** First look a little after start (catalog reads and restores go first), then every half hour. A round checks the catalog (kept for five minutes) and
 * settles pending first-sync checks; it fetches a manifest only for a release it has not classified. */
const FIRST_ROUND_DELAY_MS = 5 * 60_000;
const ROUND_INTERVAL_MS = 30 * 60_000;
const SETTLED_SYNCS_LOOKED_AT = 20;

/** Whether any source of the connector has a sync running. The uninstall guard asks the same. */
export async function connectorHasActiveRun(connectorId: string): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    const rows = await postgresQuery<{ run_id: string }>(
      "SELECT run_id FROM controller_active_runs WHERE connector_id=$1 LIMIT 1",
      [connectorId]
    );
    return rows.rows.length > 0;
  }
  return Boolean(
    getDb().prepare("SELECT run_id FROM controller_active_runs WHERE connector_id=? LIMIT 1").get<{ run_id: string }>(connectorId)
  );
}

/** Succeeded and failed syncs of any source of the connector, newest first. Cancelled, skipped and abandoned runs say nothing about a version. */
export async function settledSyncsOfConnector(connectorId: string): Promise<readonly SettledSync[]> {
  const toSyncs = (rows: readonly { started_at: string; status: string }[]): SettledSync[] =>
    rows.flatMap((row) => {
      const startedAtMs = Date.parse(row.started_at);
      return Number.isFinite(startedAtMs) && (row.status === "succeeded" || row.status === "failed")
        ? [{ startedAtMs, status: row.status }]
        : [];
    });
  if (isPostgresStorageBackend()) {
    const rows = await postgresQuery<{ started_at: string; status: string }>(
      `SELECT started_at::text AS started_at, status FROM run_history
        WHERE connector_id=$1 AND status IN ('succeeded','failed') ORDER BY started_at DESC LIMIT ${SETTLED_SYNCS_LOOKED_AT}`,
      [connectorId]
    );
    return toSyncs(rows.rows);
  }
  return toSyncs(
    getDb()
      .prepare(
        `SELECT started_at, status FROM run_history
          WHERE connector_id=? AND status IN ('succeeded','failed') ORDER BY started_at DESC LIMIT ${SETTLED_SYNCS_LOOKED_AT}`
      )
      .all<{ started_at: string; status: string }>(connectorId)
  );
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
  if (!state || !rollback || !service.catalogView || !service.resolveManifestFromCatalog) return () => undefined;
  const { catalogView, resolveManifestFromCatalog } = service;
  const updater = createAutoUpdater({
    candidateManifest: (connectorId) => resolveManifestFromCatalog(connectorId),
    catalog: () => catalogView(),
    installed: () => service.status(),
    isSyncRunning: connectorHasActiveRun,
    onChanged: () => options.onChanged?.(),
    rollback,
    settledSyncs: settledSyncsOfConnector,
    state,
    update: async (connectorId, expectDigest) => {
      const installed = await service.update(connectorId, { expectDigest });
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
  const first = setTimeout(() => void round(), FIRST_ROUND_DELAY_MS);
  const every = setInterval(() => void round(), ROUND_INTERVAL_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
