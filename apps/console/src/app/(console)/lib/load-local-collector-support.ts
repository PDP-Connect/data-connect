// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readEarlyFeatures } from "./app-config-client.ts";
import { getRunStatus, listConnectionsByConnector, listConnectorSummaries } from "./ref-client.ts";
import { readServerData } from "./server-read.ts";
import type { LocalCollectorTemplate } from "./local-collector-support.ts";
import { listOwnerConnectorTemplates } from "./rs-client.ts";

/**
 * Loads the owner connector templates the enrollment surfaces decide from.
 * Returns null when the server cannot be read, so a caller can tell "no
 * connector can be enrolled" apart from "the answer is unknown".
 */
export async function loadLocalCollectorTemplates(): Promise<readonly LocalCollectorTemplate[] | null> {
  const read = await readServerData(listOwnerConnectorTemplates());
  return read.available ? read.data : null;
}

export const DEVICE_SOURCES_UNAVAILABLE = "Data sources on your own devices are not available.";

export async function deviceSourcesAvailable(): Promise<boolean> {
  return (await readEarlyFeatures())?.deviceSources === true;
}

export async function requireDeviceSources(): Promise<void> {
  if (!(await deviceSourcesAvailable())) throw new Error(DEVICE_SOURCES_UNAVAILABLE);
}

type ControlTarget = "connections" | "connectors" | "runs";

async function connectionIsAvailable(connectionId: string): Promise<boolean> {
  const { data } = await listConnectorSummaries({ connectionRouteId: connectionId });
  const target = data.find(
    (row) => (row.connection_id === connectionId || row.connector_instance_id === connectionId)
  );
  return Boolean(target?.source_kind && target.source_kind !== "local_device");
}

async function connectorIsAvailable(connectorId: string): Promise<boolean> {
  // Legacy connector-scoped controls can choose a connection on the server.
  // With the switch off, never let a connector-only request pick a device.
  const targets = await listConnectionsByConnector(connectorId);
  return targets.every((row) => row.source_kind && row.source_kind !== "local_device");
}

/** Decide from the authenticated server's identity, not a browser-supplied source kind. */
export async function requireAvailableControlTarget(kind: ControlTarget, id: string): Promise<void> {
  if (await deviceSourcesAvailable()) return;
  let available: boolean;
  switch (kind) {
    case "connections":
      available = await connectionIsAvailable(id);
      break;
    case "connectors":
      available = await connectorIsAvailable(id);
      break;
    case "runs": {
      const run = await getRunStatus(id);
      available = run?.connector_instance_id
        ? await connectionIsAvailable(run.connector_instance_id)
        : run?.connector_id
          ? await connectorIsAvailable(run.connector_id)
          : false;
      break;
    }
  }
  if (!available) throw new Error(DEVICE_SOURCES_UNAVAILABLE);
}

/** All console operator mutations pass through one of these three wire paths. */
export async function guardDeviceSourceControlPath(path: string): Promise<void> {
  const target = /^\/_ref\/(connections|connectors|runs)\/([^/]+)(?:\/|$)/u.exec(path);
  if (target?.[1] && target[2]) {
    await requireAvailableControlTarget(target[1] as ControlTarget, decodeURIComponent(target[2]));
  }
}
