// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import type { ConnectorInstallSnapshot, ConnectorUpdateFailure } from "../../lib/connector-install-contract.ts";
import { downloadRefusalCopy } from "../../lib/connector-install-transient.ts";
import type { ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import { type ConnectorAutoUpdateView, type HeldUpdateView, isSkippedRelease, updateWaitsForPerson } from "../../lib/connector-auto-update-contract.ts";
import { couldntInstallUpdate, skippedUpdateRow, updatedOn, UPDATE_NEEDS_REVIEW } from "../../lib/connector-auto-update-words.ts";
import {
  type ConnectorInstallLifecycle,
  connectorInstallRowModel,
  connectorLifecycleLookupKey,
  packageAutoUpdate,
} from "../../lib/connector-install-presentation.ts";
import { compareNames } from "@pdpp/display/plain-words";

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
  /** Bulk updates require a successful automatic-update status read. */
  readonly autoUpdateKnown?: boolean;
  readonly blocked?: boolean;
  /** The update waits for the person: the switch is off, or the update is held. Only these are counted as "ready". */
  readonly needsYou: boolean;
  /** The held update's reason and kinds, for its sentence. */
  readonly held: HeldUpdateView | null;
  /** "Couldn't install the update from <date>.", beside Update, while that release is still the offered one. */
  readonly failedLine: string | null;
  /** "Skipped an update from <date>: it stopped the sync." */
  readonly skippedLine: string | null;
  /** "Last updated <date>" for the last update this computer installed. */
  readonly updatedLine: string | null;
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
  readonly exactFamilies?: ReadonlySet<string>;
  readonly existingAccountsUnavailable?: boolean;
  /** The automatic-update switch and each connector's held, skipped and dated updates; null when unknown. */
  readonly autoUpdate?: ConnectorAutoUpdateView | null;
  /** How a date reads in a sentence ("7 Dec"). Without it, no date line is built. */
  readonly formatDate?: (iso: string) => string;
  readonly catalogNotFresh?: ConnectorInstallSnapshot["catalogNotFresh"] | null;
  readonly catalogTransientlyUnavailable?: boolean;
  readonly existingConnectionCounts: Readonly<Record<string, number>>;
  readonly lifecycleFor: (entry: ConnectorCatalogEntry) => ConnectorInstallLifecycle | null;
}

export function buildPackageRows(input: PackageRowsInput): PackageRow[] {
  const rows: PackageRow[] = [];
  const seen = new Set<string>();
  const lookup = (key: string) => connectorLifecycleLookupKey(key, input.exactFamilies);
  const catalogIsFresh = !(input.catalogNotFresh || input.catalogTransientlyUnavailable);
  const counts = new Map<string, number>();
  for (const [key, count] of Object.entries(input.existingConnectionCounts)) {
    const identity = lookup(key);
    counts.set(identity, (counts.get(identity) ?? 0) + count);
  }
  for (const entry of input.catalog) {
    const identity = lookup(entry.connectorKey);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const lifecycle = input.lifecycleFor(entry);
    if (!lifecycle?.installed) continue;
    const model = connectorInstallRowModel(entry, lifecycle);
    const aliases = new Set(
      [entry.connectorKey, model.connectorId, lifecycle.installed.connector_id, lifecycle.catalog?.catalog_connector_id]
        .filter((key): key is string => !!key)
        .map(lookup)
    );
    const accounts = [...aliases].reduce((total, key) => total + (counts.get(key) ?? 0), 0);
    const uninstallBlock = input.existingAccountsUnavailable
      ? packagesCopy.uninstallUnknown
      : accounts > 0 ? packagesCopy.uninstallInUse(accounts) : null;
    const auto = packageAutoUpdate(input.autoUpdate ?? null, input.exactFamilies, model.connectorId, entry.connectorKey, lifecycle.installed.connector_id);
    // A release that stopped a sync is never offered again: no Update button, no count.
    const skipped = isSkippedRelease(auto, model.action?.digest) ? auto : null;
    const offered = model.action?.kind === "update" && !skipped;
    const { held, waits } = offered ? updateWaitsForPerson(input.autoUpdate ?? null, auto, model.action?.digest) : { held: null, waits: false };
    const date = input.formatDate;
    const warningDate = (at: string | null) => at !== null && date ? date(at) : null;
    const updateBlock = model.activationState === "update_available" && model.hostBlockReason
      ? packagesCopy.updateHostBlocked
      : !lifecycle.catalog?.latest && !input.catalogNotFresh ? packagesCopy.updateUnavailable : null;
    rows.push({
      canUninstall: uninstallBlock === null,
      uninstallBlock,
      canUpdate: offered && Boolean(model.action?.digest),
      autoUpdateKnown: input.autoUpdate != null,
      ...(auto?.blocked ? { blocked: true } : {}),
      needsYou: waits,
      held,
      failedLine: offered && auto?.installFailed && auto.installFailed.digest === model.action?.digest
        ? couldntInstallUpdate(warningDate(auto.installFailed.at)) : null,
      skippedLine: auto?.skipped ? skippedUpdateRow(warningDate(auto.skipped.at), auto.skipped.cause) : null,
      updatedLine: auto?.updatedAt && date ? updatedOn(date(auto.updatedAt)) : null,
      updateBlock: auto?.blocked && offered ? UPDATE_NEEDS_REVIEW : updateBlock,
      connectorId: model.connectorId,
      connectorKey: entry.connectorKey,
      displayName: entry.displayName,
      icon: entry.icon,
      updateTo: model.activationState === "update_available" && !skipped ? model.targetVersion : null,
      updateDigest: model.action?.kind === "update" ? model.action.digest : null,
      upToDate: catalogIsFresh && model.targetVersion !== null && model.activationState === "active",
      version: model.installedVersion,
    });
  }
  return rows.sort((a, b) => compareNames(a.displayName, b.displayName));
}

export function canUpdateInBulk(row: Pick<PackageRow, "canUpdate" | "held" | "blocked" | "autoUpdateKnown">): boolean {
  return row.autoUpdateKnown === true && row.canUpdate && !row.held && !row.blocked;
}

export function countPackageUpdates(input: PackageRowsInput): number {
  return buildPackageRows(input).filter((row) => row.needsYou).length;
}

export function packageVersionLine(row: Pick<PackageRow, "version" | "updateTo">): string | null {
  if (row.version && row.updateTo) return `${row.version} → ${row.updateTo}`;
  return row.version || (row.updateTo ? `Update to ${row.updateTo}` : null);
}

export const packagesCopy = {
  availableFor: (count: number) => count === 1 ? "An update is ready for 1 service." : `Updates are ready for ${count} services.`,
  catalogUnavailable: "DataConnect couldn’t reach the update catalog.",
  catalogBusy: "DataConnect is already checking for updates.",
  empty: "Every data source is up to date.",
  heading: "Data source updates",
  readFailed: "Couldn’t check for data source updates.",
  retryUpdate: "Retry update",
  troubleshooting: "Troubleshooting",
  uninstallConsequence: "Uninstalling keeps your records, and you’ll need to reinstall before you can sync again.",
  uninstallConfirm: (service: string) => `Uninstall ${service} from DataConnect?`,
  uninstallFailed: (service: string) => `Couldn’t uninstall ${service}.`,
  uninstallInUse: (count: number) => `Can’t uninstall while ${count} ${count === 1 ? "account uses" : "accounts use"} it.`,
  uninstallUnknown: "Can’t uninstall until DataConnect can check which accounts use this service.",
  updateHostBlocked: "This server can’t run the new version.",
  updateUnavailable: "DataConnect couldn’t find an update it can install.",
  updated: (service: string) => `Updated ${service}.`,
  updateFailed: (service: string) => `Couldn’t update ${service}.`,
  upToDate: "Up to date",
  viewUpdates: "View updates",
} as const;

export const updateFailureDetails = {
  registry: { note: "DataConnect couldn’t reach the service that provides updates.", retry: true, checks: true },
  server: { note: "This page couldn’t reach the DataConnect server.", retry: true, checks: true },
  busy: { note: "Another data source update is already in progress.", retry: true, checks: false },
  verification: { note: "DataConnect couldn’t verify the new version.", retry: false, checks: true },
  no_target: { note: packagesCopy.updateUnavailable, retry: true, checks: false },
  source_identity: {
    note: "It was set up in an older way that this update can’t replace yet. Nothing changed: your data and syncs are as they were.",
    retry: false,
    checks: true,
  },
  source_collision: {
    note: "This update can’t safely replace its current setup. Nothing changed: your data and syncs are as they were.",
    retry: false,
    checks: true,
  },
  not_installed: { note: "This data source was removed. Add it again to install it.", retry: false, checks: false },
  release_changed: {
    note: "A different version became the newest while this page was open. Nothing changed.",
    retry: false,
    checks: false,
  },
  download_address_refused: { note: downloadRefusalCopy.download_address_refused, retry: true, checks: false },
  download_proxy_sign_in: { note: downloadRefusalCopy.download_proxy_sign_in, retry: true, checks: false },
  download_refused: { note: downloadRefusalCopy.download_refused, retry: true, checks: false },
  unknown: { note: "DataConnect couldn’t determine what went wrong.", retry: true, checks: true },
} satisfies Record<ConnectorUpdateFailure, { note: string; retry: boolean; checks: boolean }>;
