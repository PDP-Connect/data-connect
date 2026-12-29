// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorInstallSnapshot } from "../lib/connector-install-contract.ts";
import { catalogForSource, connectorLifecycleLookupKey, packageAutoUpdate } from "../lib/connector-install-presentation.ts";
import { readServerData, ServerReadTimeoutError } from "../lib/server-read.ts";
import { existingSourcesByConnectorCatalog } from "../components/existing-sources-by-connector.ts";
import { getConnectorAutoUpdate, getConnectorInstallSnapshot } from "../lib/connector-install-client.ts";
import type { ConnectorAutoUpdateView } from "../lib/connector-auto-update-contract.ts";

export interface ConnectorUpdatesRead {
  /** The automatic-update switch and held updates; null when the server cannot say (updates then wait for the person). */
  autoUpdate?: ConnectorAutoUpdateView | null;
  exactFamilies?: ReadonlySet<string>;
  registrationUnavailable?: boolean;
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

interface UpdateReadOptions {
  connectorId?: string;
  exactFamilies?: ReadonlySet<string>;
  registrationUnavailable?: boolean;
  deadlineMs?: number;
}

/**
 * Neither optional question can use up the time available to check the release. The switch is asked before the list is
 * refreshed, so it gets one third; the names are read beside the refresh and get two.
 */
export function readConnectorUpdates({ deadlineMs = UPDATES_READ_DEADLINE_MS, ...options }: UpdateReadOptions = {}) {
  return withinDeadline(readPackagesAndAccounts(options, Math.floor(deadlineMs / 3)), deadlineMs);
}

async function readPackagesAndAccounts({ connectorId, exactFamilies, registrationUnavailable }: UpdateReadOptions, thirdMs: number) {
  const packages = getConnectorInstallSnapshot({ preferKept: true });
  const accounts = readServerData(withinDeadline(packages.then(readAccountNames), thirdMs * 2), () => true);
  const [kept, autoUpdate] = await Promise.all([
    packages,
    withinDeadline(getConnectorAutoUpdate(), thirdMs).catch(() => null),
  ]);
  // The kept list can predate a hold or still call the installed version latest.
  // In either case check the same list as Settings, within the original deadline.
  let snapshot = kept;
  if (connectorId && kept?.catalogNotFresh && !kept.catalogUnavailableReason) {
    const identity = connectorLifecycleLookupKey(connectorId, exactFamilies);
    const installed = kept.status.find((entry) => connectorLifecycleLookupKey(entry.connector_id, exactFamilies) === identity);
    const held = packageAutoUpdate(autoUpdate, exactFamilies, connectorId)?.held;
    const latest = catalogForSource(kept.catalog, connectorId, exactFamilies).find((entry) => entry.latest);
    if (installed && (!latest || latest.digest === installed.digest || (held && latest.digest !== held.digest))) {
      snapshot = await getConnectorInstallSnapshot({ preferKept: false });
      if (!snapshot || snapshot.catalogNotFresh) throw new Error("Could not confirm the current update.");
    }
  }
  const names = await accounts;
  const existingSources = names.available ? names.data : { byConnector: {}, truncated: true };
  return { autoUpdate, exactFamilies, existingSources, registrationUnavailable, snapshot };
}

async function readAccountNames(snapshot: ConnectorInstallSnapshot | null) {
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
  return existingSourcesByConnectorCatalog(connectorIds);
}
