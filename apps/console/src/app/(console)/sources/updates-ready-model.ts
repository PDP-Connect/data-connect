import { readServerData } from "../lib/server-read.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorCatalogEntry } from "../lib/connection-catalog.ts";
import type { ConnectorInstallSnapshot } from "../lib/connector-install-contract.ts";
import {
  buildConnectorInstallLifecycleByConnector,
  connectorInstallRowModel,
  connectorLookupKey,
} from "../lib/connector-install-presentation.ts";

export interface UpdatesReadyModel {
  serviceCount: number;
}

export type UpdatesReadyDemoScenario = "update-one" | "update-two" | "update-four" | "update-finished-one-failure";

/** Count each installed service with an update once, even if several accounts use it. */
export function buildUpdatesReadyModel(
  snapshot: ConnectorInstallSnapshot | null,
  sourcesByConnector: Readonly<Record<string, readonly { displayName: string }[]>>
): UpdatesReadyModel | null {
  if (!snapshot) return null;

  const activeKeys = new Set(
    Object.keys(sourcesByConnector)
      .filter((key) => sourcesByConnector[key]?.length)
      .map(connectorLookupKey)
  );
  const lifecycles = Object.values(buildConnectorInstallLifecycleByConnector(snapshot.catalog, snapshot.status));
  let serviceCount = 0;

  for (const lifecycle of lifecycles) {
    const { catalog, installed } = lifecycle;
    if (!catalog || !installed) continue;
    const aliases = [catalog.connector_id, catalog.connector_key, catalog.catalog_connector_id, installed.connector_id];
    if (!aliases.some((key) => key && activeKeys.has(connectorLookupKey(key)))) continue;

    const row = connectorInstallRowModel(
      {
        connectorKey: catalog.connector_key,
        publicTier: catalog.tier ?? installed.tier ?? "supported",
      } as ConnectorCatalogEntry,
      lifecycle
    );
    if (row.action?.kind === "update") serviceCount += 1;
  }
  return serviceCount > 0 ? { serviceCount } : null;
}

export interface ConnectorUpdatesRead {
  existingSources: {
    byConnector: Readonly<Record<string, readonly { displayName: string }[]>>;
    truncated: boolean;
  };
  snapshot: ConnectorInstallSnapshot | null;
}

/** The separate update read can fail without replacing the data sources list. */
export function readUpdatesReadySafely(read: () => Promise<ConnectorUpdatesRead>): Promise<UpdatesReadyModel | null | "unavailable"> {
  return readServerData(Promise.resolve().then(read)).then((result) => {
    if (!result.available) return "unavailable" as const;
    const { existingSources, snapshot } = result.data;
    if (existingSources.truncated || snapshot?.catalogNotFresh || snapshot?.catalogUnavailableReason) {
      return "unavailable";
    }
    return buildUpdatesReadyModel(snapshot, existingSources.byConnector);
  });
}

export function isUpdatesReadyDemoScenario(value: string): value is UpdatesReadyDemoScenario {
  return value === "update-one" || value === "update-two" || value === "update-four" || value === "update-finished-one-failure";
}

export function buildUpdatesReadyDemo(scenario: UpdatesReadyDemoScenario): UpdatesReadyModel {
  return { serviceCount: scenario === "update-one" ? 1 : scenario === "update-four" ? 4 : 2 };
}
