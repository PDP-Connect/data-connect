// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Runs the automatic connector updater on a timer, reading syncs from the run tables. */
import { createAutoUpdater, previousSucceededPerSource, type SettledRun } from "./connector-install/auto-updater.ts";
import type { ConnectorInstallService } from "./connector-install/index.ts";
import { getDefaultSchedulerStore } from "./stores/scheduler-store.ts";
import { ownersOfSourceIds, settledRunRowsOfConnector } from "./stores/connector-auto-update-store.ts";

/** First look a little after start (catalog reads and restores go first), then every half hour. A round checks the catalog (kept for five minutes) and
 * settles pending first-sync checks; it fetches a manifest only for a release it has not classified. */
const FIRST_ROUND_DELAY_MS = 5 * 60_000;
const ROUND_INTERVAL_MS = 30 * 60_000;


/** Whether any source of the connector has a sync admitted or running (an active-run row). The uninstall guard asks the same. */
export async function connectorHasActiveRun(connectorId: string): Promise<boolean> {
  return (await getDefaultSchedulerStore().listActiveRuns()).some((run) => run.connector_id === connectorId);
}

/** Earliest eligible post-swap run, latest pre-swap run, or latest success per source. */
export async function settledRunsOfConnector(
  connectorId: string,
  sinceIso: string | null,
  selection?: { readonly before?: string; readonly latestSuccess?: boolean }
): Promise<readonly SettledRun[]> {
  const rows = await settledRunRowsOfConnector(connectorId, sinceIso, selection);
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
export const ownersOfSources = ownersOfSourceIds;

export function startConnectorAutoUpdates(
  service: ConnectorInstallService,
  options: {
    readonly beginRound?: () => () => void;
    readonly onChanged?: () => void;
    readonly onError?: (error: unknown) => void;
    readonly onInstallFailed?: (update: string, error: unknown) => void;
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
    ...(options.onInstallFailed ? { onInstallFailed: options.onInstallFailed } : {}),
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
    const done = options.beginRound?.();
    try {
      await updater.runOnce();
    } catch (error) {
      options.onError?.(error);
    } finally {
      done?.();
      running = false;
    }
  };
  // A swap a stopped process left half done is settled at start, not five minutes later.
  const doneReconciling = options.beginRound?.();
  void reconcile().then(() => options.onChanged?.(), (error) => options.onError?.(error)).finally(doneReconciling);
  const first = setTimeout(() => void round(), FIRST_ROUND_DELAY_MS);
  const every = setInterval(() => void round(), ROUND_INTERVAL_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
