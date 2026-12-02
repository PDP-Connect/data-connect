// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readServerData } from "../lib/server-read.ts";
import { countPackageUpdates, type PackageRowsInput } from "../settings/packages/package-rows-model.ts";

export interface UpdatesReadyModel {
  serviceCount: number;
}

export type UpdatesReadyDemoScenario = "update-one" | "update-two" | "update-four" | "update-finished-one-failure";

interface UpdatesPackageRead extends PackageRowsInput {
  readonly catalogTransientlyUnavailable?: boolean;
  readonly packageInventoryIncomplete?: boolean;
}

/** The Settings table defines which packages can update. */
export function buildUpdatesReadyModel(read: UpdatesPackageRead): UpdatesReadyModel | null | "unavailable" {
  if (read.catalogNotFresh || read.catalogTransientlyUnavailable || read.packageInventoryIncomplete) return "unavailable";
  const serviceCount = countPackageUpdates(read);
  return serviceCount ? { serviceCount } : null;
}

/** The separate update read can fail without replacing the data sources list. */
export async function readUpdatesReadySafely(read: () => Promise<UpdatesPackageRead>): Promise<UpdatesReadyModel | null | "unavailable"> {
  const result = await readServerData(Promise.resolve().then(read).then(buildUpdatesReadyModel));
  return result.available ? result.data : "unavailable";
}

export function isUpdatesReadyDemoScenario(value: string): value is UpdatesReadyDemoScenario {
  return value === "update-one" || value === "update-two" || value === "update-four" || value === "update-finished-one-failure";
}

export function buildUpdatesReadyDemo(scenario: UpdatesReadyDemoScenario): UpdatesReadyModel {
  return { serviceCount: scenario === "update-one" ? 1 : scenario === "update-four" ? 4 : 2 };
}
