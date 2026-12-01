// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import type { ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import type { ConnectorInstallLifecycle } from "../../lib/connector-install-presentation.ts";
import { connectorLookupKey, isUninstallableCatalogEntry } from "../../lib/connector-install-presentation.ts";
import { sourceSetupAction, sourceSetupCardModel } from "../../lib/source-setup-presentation.ts";

/**
 * The list on `/sources/add` (design "Page 1"). One row per service a person
 * can connect on this install, A to Z, plus every service they already have.
 * A service they have is always a row marked "Added": picking it adds a second
 * account when that is possible and opens its own page when it is not. A
 * service the server says cannot be connected, and that they do not have, is
 * not a row; it only answers a search that names it.
 */
export interface AddSourceRow {
  /** True when the person already has an account of this service. */
  readonly added: boolean;
  /** A short note when the server says this computer cannot set the service up; null when it can. */
  readonly blockedNote: string | null;
  readonly connectorKey: string;
  readonly displayName: string;
  readonly href: string;
  readonly icon: ConnectorIconLike | null | undefined;
}

export interface AddSourceListModel {
  readonly accountsNotInCatalog: boolean;
  readonly existingAccountsUnavailable: boolean;
  /** Names of services that exist here but cannot be connected. Used only by search. */
  readonly notAddable: readonly string[];
  readonly rows: readonly AddSourceRow[];
}

export interface AddSourceListInput {
  readonly existingAccountsUnavailable: boolean;
  readonly catalog: readonly ConnectorCatalogEntry[];
  readonly catalogTransientlyUnavailable: boolean;
  /** Ids of the accounts the person already has, by connector key. */
  readonly existingConnectionIds: Readonly<Record<string, readonly string[]>>;
  /** `null` means the server has no install routes: no package facts exist. */
  readonly lifecycleFor: (entry: ConnectorCatalogEntry) => ConnectorInstallLifecycle | null;
}

export const BLOCKED_NOTE = "Can't be added on this computer yet";

/** The server's verdict says a sign-in service cannot be set up here now (a package to install is not a block). */
export function signInBlocked(entry: ConnectorCatalogEntry, packageNeedsInstall = false): boolean {
  const readiness = entry.readiness;
  // "install" is only a way forward while the console also sees the package as not installed: then the page gets it ready.
  return readiness !== null && readiness.browserBound && readiness.action !== "connect" && !(readiness.action === "install" && packageNeedsInstall);
}

export function addSourceHref(connectorKey: string): string {
  return `/sources/add/${encodeURIComponent(connectorKey)}`;
}

/**
 * Whether the server lets a person connect this service here. Both facts must
 * hold: setup is available now or after installing its package, and the install
 * state does not block it (no package to get, or a host that cannot run it).
 */
export function isConnectableEntry(
  entry: ConnectorCatalogEntry,
  lifecycle: ConnectorInstallLifecycle | null,
  catalogTransientlyUnavailable: boolean
): boolean {
  const card = sourceSetupCardModel(entry, lifecycle, catalogTransientlyUnavailable);
  // A fresh local collector gets its setup proof from the installed package.
  // Use the card's install eligibility without admitting other setup-less kinds.
  if (sourceSetupAction(entry) === null && !(entry.disposition === "local_collector_unproven" && !card.noSetupPath)) {
    return false;
  }
  if (!catalogTransientlyUnavailable && isUninstallableCatalogEntry(entry, lifecycle)) {
    return false;
  }
  return !card.unavailable;
}

/**
 * The one "can be added" rule: connectable AND not blocked at sign-in. The list, the alias choice
 * and the add page all ask this, so none of them offers a service that would then say it cannot.
 */
export function canBeAdded(
  entry: ConnectorCatalogEntry,
  lifecycle: ConnectorInstallLifecycle | null,
  catalogTransientlyUnavailable: boolean
): boolean {
  return (
    isConnectableEntry(entry, lifecycle, catalogTransientlyUnavailable) &&
    !signInBlocked(entry, sourceSetupCardModel(entry, lifecycle, catalogTransientlyUnavailable).packageNeedsInstall)
  );
}

/** The page of a data source the person already has (also where "You already have ..." links). */
export function existingSourceHref(connectorKey: string, connectionId: string): string {
  return `/sources/${encodeURIComponent(connectorKey)}?connection_id=${encodeURIComponent(connectionId)}`;
}

function compareByName(a: { displayName: string }, b: { displayName: string }): number {
  return a.displayName.localeCompare(b.displayName);
}

/** One alias choice for the list and every route that opens a service. */
export function selectCatalogAlias(
  aliases: readonly ConnectorCatalogEntry[],
  input: Omit<AddSourceListInput, "catalog" | "existingAccountsUnavailable">
): ConnectorCatalogEntry | null {
  return aliases.find((entry) => canBeAdded(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable))
    ?? aliases.find((entry) => isConnectableEntry(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable))
    ?? aliases.find((entry) => input.existingConnectionIds[entry.connectorKey]?.length)
    ?? aliases[0]
    ?? null;
}

export function buildAddSourceList(input: AddSourceListInput): AddSourceListModel {
  const rows: AddSourceRow[] = [];
  const notAddable: string[] = [];
  const accounts = new Map<string, string>();
  for (const [key, ids] of Object.entries(input.existingConnectionIds)) {
    if (ids[0]) accounts.set(connectorLookupKey(key), ids[0]);
  }
  const groups = new Map<string, ConnectorCatalogEntry[]>();
  for (const entry of input.catalog) {
    const identity = connectorLookupKey(entry.connectorKey);
    const group = groups.get(identity);
    if (group) group.push(entry);
    else groups.set(identity, [entry]);
  }
  for (const [identity, aliases] of groups) {
    const entry = selectCatalogAlias(aliases, input)!;
    const connectable = isConnectableEntry(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable);
    const firstAccount = accounts.get(identity) ?? null;
    const addable = canBeAdded(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable);
    if (connectable || firstAccount !== null || entry.deploymentReadiness.state === "unchecked") {
      rows.push({
        added: firstAccount !== null,
        blockedNote: entry.deploymentReadiness.state === "unchecked"
          ? "Couldn't check this source's setup. Try again."
          : connectable && signInBlocked(entry, sourceSetupCardModel(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable).packageNeedsInstall) ? BLOCKED_NOTE : null,
        connectorKey: entry.connectorKey,
        displayName: entry.displayName,
        href: !addable && firstAccount !== null ? existingSourceHref(entry.connectorKey, firstAccount) : addSourceHref(entry.connectorKey),
        icon: entry.icon,
      });
    } else {
      notAddable.push(entry.displayName);
    }
  }
  rows.sort(compareByName);
  notAddable.sort((a, b) => a.localeCompare(b));
  return { existingAccountsUnavailable: input.existingAccountsUnavailable, accountsNotInCatalog: [...accounts.keys()].some((key) => !groups.has(key)), notAddable, rows };
}

export type AddSourceSearchResult =
  | { readonly kind: "rows"; readonly rows: readonly AddSourceRow[] }
  | { readonly kind: "cannot-add"; readonly name: string }
  | { readonly kind: "no-match"; readonly query: string };

function matches(name: string, needle: string): boolean {
  return name.toLowerCase().includes(needle);
}

export function searchAddSourceList(model: AddSourceListModel, query: string, developerMode = false): AddSourceSearchResult {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return { kind: "rows", rows: model.rows };
  }
  const rows = model.rows.filter((row) => matches(row.displayName, needle));
  if (rows.length > 0) {
    return { kind: "rows", rows };
  }
  const blocked = developerMode ? model.notAddable.find((name) => matches(name, needle)) : undefined;
  if (blocked) {
    return { kind: "cannot-add", name: blocked };
  }
  return { kind: "no-match", query: query.trim() };
}

export const ADD_SOURCE_COPY = {
  heading: "Add a data source",
  loadFailed: "The list of services didn't load. Check that this computer is online.",
  lead: "Pick a service. DataConnect copies your data from it to this computer.",
  retry: "Try again",
  showAll: "Show all services",
  searchPlaceholder: "Search for a service",
} as const;

/** The one quiet line above a list that is the kept copy; `shownAt` is already in the person's local time. */
export function notFreshCopy(shownAt: string | null): string {
  return shownAt === null
    ? "Couldn't check for new services."
    : `Couldn't check for new services. Showing the list from ${shownAt}.`;
}

export function cannotAddCopy(name: string): string {
  return `${name} can't be added yet.`;
}

export function noMatchCopy(query: string): string {
  return `Nothing matches "${query}".`;
}
