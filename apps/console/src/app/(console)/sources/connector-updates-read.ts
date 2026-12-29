// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorInstallSnapshot } from "../lib/connector-install-contract.ts";
import { catalogForSource, connectorLookupKey } from "../lib/connector-install-presentation.ts";
import { readServerData, ServerReadTimeoutError } from "../lib/server-read.ts";
import { existingSourcesByConnectorCatalog } from "../components/existing-sources-by-connector.ts";
import { getConnectorAutoUpdate, getConnectorInstallSnapshot } from "../lib/connector-install-client.ts";
import { autoUpdateFor, type ConnectorAutoUpdateView } from "../lib/connector-auto-update-contract.ts";

export interface ConnectorUpdatesRead {
  /** The automatic-update switch and held updates; null when the server cannot say (updates then wait for the person). */
  autoUpdate?: ConnectorAutoUpdateView | null;
  existingSources: {
    byConnector: Readonly<Record<string, readonly { displayName: string }[]>>;
    truncated: boolean;
  };
  snapshot: ConnectorInstallSnapshot | null;
}

/** These reads also power the Add page's install and existing-source view. */
export { existingSourcesByConnectorCatalog, getConnectorInstallSnapshot };

/**
 * How long the optional updates read may wait for the package catalog. The
 * catalog comes from a remote registry; offline or with a slow registry it can
 * take tens of seconds, and the page stream stays open until this read ends.
 */
export const UPDATES_READ_DEADLINE_MS = 3000;

export function withinDeadline<T>(read: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ServerReadTimeoutError(`The package catalog did not answer within ${deadlineMs} ms.`)),
      deadlineMs
    );
  });
  return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

/** Keep package state and the full kind-to-data-source map in one isolated read. */
export function readConnectorUpdates({ connectorId, deadlineMs = UPDATES_READ_DEADLINE_MS }: {
  connectorId?: string;
  deadlineMs?: number;
} = {}) {
  return withinDeadline(readPackagesAndAccounts(connectorId), deadlineMs);
}

async function readPackagesAndAccounts(connectorId?: string) {
  const [kept, autoUpdate] = await Promise.all([
    getConnectorInstallSnapshot({ preferKept: true }),
    getConnectorAutoUpdate().catch(() => null),
  ]);
  // The kept list can predate a hold or still call the installed version latest.
  // In either case check the same list as Settings, within the original deadline.
  let snapshot = kept;
  if (connectorId && kept?.catalogNotFresh && !kept.catalogUnavailableReason) {
    const identity = connectorLookupKey(connectorId);
    const installed = kept.status.find((entry) => connectorLookupKey(entry.connector_id) === identity);
    const held = autoUpdateFor(autoUpdate, connectorId)?.held;
    const latest = catalogForSource(kept.catalog, connectorId).find((entry) => entry.latest);
    if (installed && (!latest || latest.digest === installed.digest || (held && latest.digest !== held.digest))) {
      snapshot = await getConnectorInstallSnapshot({ preferKept: false });
      if (!snapshot || snapshot.catalogNotFresh) throw new Error("Could not confirm the current update.");
    }
  }
  const connectorIds = snapshot
    ? [
        ...new Set(
          [
            ...snapshot.catalog.flatMap((entry) => [
              entry.connector_id,
              entry.connector_key,
              entry.catalog_connector_id,
            ]),
            ...snapshot.status.map((entry) => entry.connector_id),
          ].filter((value): value is string => Boolean(value))
        ),
      ]
    : [];
  // Account names explain the impact of updating. Losing them cannot veto a valid package offer.
  const accounts = await readServerData(existingSourcesByConnectorCatalog(connectorIds), () => true);
  const existingSources = accounts.available ? accounts.data : { byConnector: {}, truncated: true };
  return { autoUpdate, existingSources, snapshot };
}
