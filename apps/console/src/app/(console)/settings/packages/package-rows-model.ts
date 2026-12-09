// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import type { ConnectorInstallSnapshot, ConnectorUpdateFailure } from "../../lib/connector-install-contract.ts";
import { UPDATE_NOT_ALLOWED_COPY } from "../../sources/[connector]/source-detail-copy.ts";
import type { ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import {
  type ConnectorInstallLifecycle,
  connectorInstallRowModel,
  connectorLookupKey,
} from "../../lib/connector-install-presentation.ts";

/** One row of "Data source packages": a service whose package is on this computer. */
export interface PackageRow {
  readonly connectorId: string;
  readonly connectorKey: string;
  readonly displayName: string;
  readonly icon: ConnectorIconLike | null | undefined;
  /** True only when no data source uses the package. */
  readonly canUninstall: boolean;
  readonly uninstallBlock: string | null;
  readonly canUpdate: boolean;
  readonly updateBlock: string | null;
  /** The reported version of an available update, including one blocked here. */
  readonly updateTo: string | null;
  /** The release `updateTo` names. Every update from this row, alone or in a batch, asks for exactly it. Null when no update can start. */
  readonly updateDigest: string | null;
  readonly upToDate: boolean;
  readonly version: string | null;
}

export interface PackageRowsInput {
  readonly catalog: readonly ConnectorCatalogEntry[];
  readonly existingAccountsUnavailable?: boolean;
  readonly catalogNotFresh?: ConnectorInstallSnapshot["catalogNotFresh"] | null;
  readonly catalogTransientlyUnavailable?: boolean;
  readonly existingConnectionCounts: Readonly<Record<string, number>>;
  readonly lifecycleFor: (entry: ConnectorCatalogEntry) => ConnectorInstallLifecycle | null;
}

export function buildPackageRows(input: PackageRowsInput): PackageRow[] {
  const rows: PackageRow[] = [];
  const seen = new Set<string>();
  const catalogIsFresh = !(input.catalogNotFresh || input.catalogTransientlyUnavailable);
  const counts = new Map<string, number>();
  for (const [key, count] of Object.entries(input.existingConnectionCounts)) {
    const identity = connectorLookupKey(key);
    counts.set(identity, (counts.get(identity) ?? 0) + count);
  }
  for (const entry of input.catalog) {
    const identity = connectorLookupKey(entry.connectorKey);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const lifecycle = input.lifecycleFor(entry);
    if (!lifecycle?.installed) continue;
    const model = connectorInstallRowModel(entry, lifecycle);
    const aliases = new Set(
      [entry.connectorKey, model.connectorId, lifecycle.installed.connector_id, lifecycle.catalog?.catalog_connector_id]
        .filter((key): key is string => !!key)
        .map(connectorLookupKey)
    );
    const accounts = [...aliases].reduce((total, key) => total + (counts.get(key) ?? 0), 0);
    const uninstallBlock = input.existingAccountsUnavailable
      ? packagesCopy.uninstallUnknown
      : accounts > 0 ? packagesCopy.uninstallInUse(accounts) : null;
    const updateBlock = model.activationState === "update_available" && model.hostBlockReason
      ? packagesCopy.updateHostBlocked
      : !lifecycle.catalog?.latest && !input.catalogNotFresh ? packagesCopy.updateUnavailable : null;
    rows.push({
      canUninstall: uninstallBlock === null,
      uninstallBlock,
      canUpdate: model.action?.kind === "update" && Boolean(model.action.digest),
      updateBlock,
      connectorId: model.connectorId,
      connectorKey: entry.connectorKey,
      displayName: entry.displayName,
      icon: entry.icon,
      updateTo: model.activationState === "update_available" ? model.targetVersion : null,
      updateDigest: model.action?.kind === "update" ? model.action.digest : null,
      upToDate: catalogIsFresh && model.targetVersion !== null && model.activationState === "active",
      version: model.installedVersion,
    });
  }
  return rows.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function countPackageUpdates(input: PackageRowsInput): number {
  return buildPackageRows(input).filter((row) => row.canUpdate).length;
}

export function packageVersionLine(row: Pick<PackageRow, "version" | "updateTo">): string | null {
  if (row.version && row.updateTo) return `${row.version} → ${row.updateTo}`;
  return row.version || (row.updateTo ? `Update to ${row.updateTo}` : null);
}

export const packagesCopy = {
  availableFor: (count: number) => `Updates are ready for ${count} data ${count === 1 ? "source" : "sources"}.`,
  catalogUnavailable: "DataConnect couldn't reach the update catalog.",
  catalogBusy: "DataConnect is already checking for updates.",
  empty: "Every data source is up to date.",
  heading: "Data source updates",
  readFailed: "Couldn't check for data source updates.",
  retryUpdate: "Retry update",
  serverChecks: "Server checks",
  uninstallConsequence: "Uninstalling keeps your records, and you’ll need to reinstall before you can sync again.",
  uninstallConfirm: (service: string) => `Uninstall ${service} from DataConnect?`,
  uninstallFailed: (service: string) => `Couldn't uninstall ${service}.`,
  uninstallInUse: (count: number) => `Can't uninstall while ${count} ${count === 1 ? "account uses" : "accounts use"} it.`,
  uninstallUnknown: "Can't uninstall until DataConnect can check which accounts use this service.",
  updateHostBlocked: "This server can't run the new version.",
  updateUnavailable: "DataConnect couldn't find an update it can install.",
  updated: (service: string) => `Updated ${service}.`,
  updateFailed: (service: string) => `Couldn't update ${service}.`,
  upToDate: "Up to date",
  viewUpdates: "View updates",
} as const;

export const updateFailureDetails = {
  registry: { note: "DataConnect couldn't reach the service that provides updates.", retry: true, checks: true },
  server: { note: "This page couldn't reach the DataConnect server.", retry: true, checks: true },
  busy: { note: "Another data source update is already in progress.", retry: true, checks: false },
  verification: { note: "DataConnect couldn't verify the new version.", retry: false, checks: true },
  no_target: { note: packagesCopy.updateUnavailable, retry: true, checks: false },
  source_identity: {
    note: "It was set up in an older way that this update can't replace yet. Nothing changed: your data and syncs are as they were.",
    retry: false,
    checks: true,
  },
  source_collision: {
    note: "This update can't safely replace its current setup. Nothing changed: your data and syncs are as they were.",
    retry: false,
    checks: true,
  },
  release_changed: {
    note: "A different version became the newest while this page was open. Nothing changed.",
    retry: false,
    checks: false,
  },
  not_allowed: { note: UPDATE_NOT_ALLOWED_COPY, retry: false, checks: false },
  unknown: { note: "DataConnect couldn't determine what went wrong.", retry: true, checks: true },
} satisfies Record<ConnectorUpdateFailure, { note: string; retry: boolean; checks: boolean }>;
