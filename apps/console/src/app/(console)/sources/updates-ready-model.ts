// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readServerData } from "../lib/server-read.ts";
import { connectorLifecycleLookupKey } from "../lib/connector-install-presentation.ts";
import { buildPackageRows, type PackageRowsInput } from "../settings/packages/package-rows-model.ts";

export interface UpdatesReadyModel {
  serviceCount: number;
  exactFamilies?: ReadonlySet<string>;
  /** Both catalog and installed spellings. Demo counts have no real sources. */
  waitingFor?: ReadonlySet<string>;
}

export type UpdatesReadyDemoScenario = "update-one" | "update-two" | "update-four" | "update-finished-one-failure";

interface UpdatesPackageRead extends PackageRowsInput {
  readonly catalogTransientlyUnavailable?: boolean;
  readonly packageInventoryIncomplete?: boolean;
}

/** The Settings table defines which packages can update. */
export function buildUpdatesReadyModel(read: UpdatesPackageRead): UpdatesReadyModel | null | "unavailable" {
  if (read.catalogNotFresh || read.catalogTransientlyUnavailable || read.packageInventoryIncomplete) return "unavailable";
  const rows = buildPackageRows(read).filter((row) => row.canUpdate && row.needsYou);
  if (!rows.length) return null;
  const lookup = (key: string) => connectorLifecycleLookupKey(key, read.exactFamilies);
  const waitingFor = new Set(rows.flatMap((row) => [lookup(row.connectorId), lookup(row.connectorKey)]));
  return { serviceCount: rows.length, waitingFor, ...(read.exactFamilies?.size ? { exactFamilies: read.exactFamilies } : {}) };
}

/** The separate update read can fail without replacing the data sources list. */
export async function readUpdatesReadySafely(read: () => Promise<UpdatesPackageRead>): Promise<UpdatesReadyModel | null | "unavailable"> {
  const result = await readServerData(Promise.resolve().then(read).then(buildUpdatesReadyModel), () => true);
  return result.available ? result.data : "unavailable";
}

export function isUpdatesReadyDemoScenario(value: string): value is UpdatesReadyDemoScenario {
  return value === "update-one" || value === "update-two" || value === "update-four" || value === "update-finished-one-failure";
}

export function buildUpdatesReadyDemo(scenario: UpdatesReadyDemoScenario): UpdatesReadyModel {
  return { serviceCount: scenario === "update-one" ? 1 : scenario === "update-four" ? 4 : 2 };
}
