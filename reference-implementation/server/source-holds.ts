// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads what `sourceHold` needs, for the scheduler and for the page, so both give the same answer.
 *
 * Schedules are listed for the whole install, so these reads are install-wide too. A person's own request still sees
 * only the sources its own read returned: the caller asks for those ids.
 */

import { type DisplayNeed, refusedForDisplay, type SourceCredential, type SourceHold, sourceHold } from "../lib/source-hold.ts";
import { privateDisplayMissing } from "../runtime/host-private-display.ts";
import { getConnectorManifest } from "./auth.ts";
import { classifyConnectorIntentModality } from "./connection-setup-plan.ts";
import { type SystemScope, systemScope } from "./person-scope.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import {
  createPostgresConnectorInstanceCredentialStore,
  createSqliteConnectorInstanceCredentialStore,
} from "./stores/connector-instance-credential-store.ts";
import type { SchedulerStore } from "./stores/scheduler-store.ts";
import { requiresSavedSecret } from "./stores/static-secret-run-credentials.ts";

const SOURCE_HOLDS_SCOPE: SystemScope = systemScope("whether each scheduled source may start by itself");

export interface HeldSource {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
}

export interface SourceHolds {
  /** Whether another source that crashed DataConnect last time is syncing now, whoever started it. */
  readonly markedRunInProgress: (exceptConnectorInstanceId: string) => Promise<boolean>;
  readonly read: (sources: readonly HeldSource[]) => Promise<ReadonlyMap<string, SourceHold>>;
}

/** A newer version of a connector may need no browser any more. An unknown manifest counts as one that does. */
async function opensBrowser(connectorId: string): Promise<boolean> {
  const manifest = await getConnectorManifest(connectorId);
  return !manifest || classifyConnectorIntentModality(manifest) === "browser_bound";
}

const savedCredentials = () =>
  isPostgresStorageBackend()
    ? createPostgresConnectorInstanceCredentialStore()
    : createSqliteConnectorInstanceCredentialStore();

export function createSourceHolds(
  schedulerStore: Pick<SchedulerStore, "listActiveRuns" | "listHistoryImportRuns">,
  now: () => number = Date.now,
  displayMissing: () => Promise<boolean> = privateDisplayMissing
): SourceHolds {
  async function read(sources: readonly HeldSource[]): Promise<ReadonlyMap<string, SourceHold>> {
    if (sources.length === 0) {
      return new Map();
    }
    const ids = sources.map((source) => source.connectorInstanceId);
    const [rows, saved] = await Promise.all([
      schedulerStore.listHistoryImportRuns?.(SOURCE_HOLDS_SCOPE, ids) ?? [],
      savedCredentials().getMetadataByInstanceIds(ids),
    ]);

    async function credentialOf({ connectorId, connectorInstanceId }: HeldSource): Promise<SourceCredential | null> {
      const row = saved.get(connectorInstanceId);
      if (row?.status === "active") {
        return { kind: row.credentialKind, savedAt: row.rotatedAt ?? row.capturedAt, usable: true };
      }
      return requiresSavedSecret(await getConnectorManifest(connectorId))
        ? { kind: row?.credentialKind ?? null, savedAt: null, usable: false }
        : null;
    }

    const at = now();
    // Both are asked only when a refusal is there to judge, so that a display program or a connector without a browser
    // ends the wait at once.
    const noDisplay = rows.some(refusedForDisplay) && (await displayMissing());
    async function displayNeed(connectorId: string, runs: typeof rows): Promise<DisplayNeed> {
      if (runs.some(refusedForDisplay) && !(await opensBrowser(connectorId))) {
        return "not_needed";
      }
      return noDisplay ? "missing" : "needed";
    }
    return new Map(
      await Promise.all(
        sources.map(async (source): Promise<[string, SourceHold]> => {
          const id = source.connectorInstanceId;
          const runs = rows.filter((row) => row.connectorInstanceId === id);
          return [id, sourceHold(runs, await credentialOf(source), at, await displayNeed(source.connectorId, runs))];
        })
      )
    );
  }

  async function markedRunInProgress(exceptConnectorInstanceId: string): Promise<boolean> {
    const running = (await schedulerStore.listActiveRuns()).flatMap((run) => {
      const connectorInstanceId = run.connector_instance_id ?? run.connector_id;
      return connectorInstanceId === exceptConnectorInstanceId ? [] : [{ connectorId: run.connector_id, connectorInstanceId }];
    });
    // A run still going is not an end, so each answer is the one its source had when this run started.
    return [...(await read(running)).values()].some((hold) =>
      hold.start === "now" ? hold.marked : hold.reason === "crashed"
    );
  }

  return { markedRunInProgress, read };
}
