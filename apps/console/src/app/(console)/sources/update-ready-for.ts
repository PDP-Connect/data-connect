// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { connectorLookupKey } from "../lib/connector-install-presentation.ts";
import { readServerData } from "../lib/server-read.ts";
import { stopNeedsUpdate } from "../lib/source-status-words.ts";
import type { RefConnectorSummary } from "../lib/ref-client.ts";
import { buildPackageRows, type PackageRowsInput } from "../settings/packages/package-rows-model.ts";

/** Whether an update is ready for a data source's connector: true, false, or undefined when the read did not answer. */
export type UpdateReadyFor = (connectorId: string) => boolean | undefined;

interface PackageRead extends PackageRowsInput {
  readonly catalogTransientlyUnavailable?: boolean;
  readonly packageInventoryIncomplete?: boolean;
}

/**
 * The connectors with an update for the person to make: one the Settings packages table offers (`PackageRow.canUpdate`,
 * never a skipped release) that waits for the person (`PackageRow.needsYou`: not one that installs on its own). The source
 * page's own update reads the same rule. A catalog that is not fresh or an inventory that is incomplete answers "unknown", not "none".
 */
export function updateReadyFromPackages(read: PackageRead): UpdateReadyFor | undefined {
  if (read.catalogNotFresh || read.catalogTransientlyUnavailable || read.packageInventoryIncomplete) return undefined;
  const ready = new Set(buildPackageRows(read).filter((row) => row.canUpdate && row.needsYou).flatMap((row) => [connectorLookupKey(row.connectorId), connectorLookupKey(row.connectorKey)]));
  return (connectorId) => ready.has(connectorLookupKey(connectorId));
}

/** The same bound as the Data sources updates banner (`UPDATES_READ_DEADLINE_MS`); not imported, to keep this module free of the install client. */
const READ_DEADLINE_MS = 3000;

/**
 * Reads the package state only when a source's newest stop needs an update (`stopNeedsUpdate`), so no other page load
 * pays for the read. Home and the Data sources list pass the answer to each source's status words. The caller supplies the
 * read, which keeps this module free of the catalog's server-only imports.
 */
export async function readUpdateReadyFor(sources: readonly Pick<RefConnectorSummary, "last_run">[], read: () => Promise<PackageRead>): Promise<UpdateReadyFor | undefined> {
  if (!sources.some(stopNeedsUpdate)) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The package catalog did not answer in time.")), READ_DEADLINE_MS); });
  const result = await readServerData(Promise.race([Promise.resolve().then(read), deadline]).then(updateReadyFromPackages).finally(() => clearTimeout(timer)), () => true);  // a status hint degrades to unknown on any read failure; it must not break the page
  return result.available ? result.data : undefined;
}
