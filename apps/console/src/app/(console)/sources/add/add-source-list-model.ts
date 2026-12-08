// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatConnectorNameForDisplay } from "@pdpp/display";
import type { ConnectorIconLike } from "@pdpp/brand-react";
import type { ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import type { ConnectorInstallSnapshot } from "../../lib/connector-install-contract.ts";
import type { ConnectorInstallLifecycle } from "../../lib/connector-install-presentation.ts";
import { connectorInstallHostBlock, connectorLookupKey, isUninstallableCatalogEntry } from "../../lib/connector-install-presentation.ts";
import { browserBoundWithStoredCredentials, sourceSetupAction, sourceSetupCardModel, type SourceSetupCardModel } from "../../lib/source-setup-presentation.ts";

import { filterCatalogForDevelopmentVisibility } from "../../lib/source-setup-development.ts";
import { addSourceBlockCopy, browserSetupBlock, type AddSourceBlock, type AddSourceBlockKind, keyCopy, savedSignInCopy, type SetupLink } from "./connect-copy.ts";

/** How a service connects, from what its connector declares; the list is grouped and ordered by it. */
export type SetupGroup = "sign-in" | "key" | "file" | "unspecified" | "computer";

const SETUP_GROUP_ORDER: Readonly<Record<SetupGroup, number>> = { "sign-in": 0, key: 1, file: 2, unspecified: 3, "computer": 4 };

export interface AddSourceRow {
  readonly accountCount: number;
  readonly action: SetupLink | null;
  readonly block: AddSourceBlock | null;
  readonly connectorKey: string;
  readonly displayName: string;
  readonly collisionWay?: {
    readonly title: string;
    readonly accessibleName: string;
    /** What the catalog calls this row. */
    readonly catalogLabel?: string;
    /** Set by a search, only when name and way both repeat among the rows it shows: a line that tells the rows apart. */
    readonly distinguisher?: string;
  };
  readonly group: SetupGroup;
  readonly icon: ConnectorIconLike | null | undefined;
  readonly method: string | null;
  readonly publicTier: ConnectorCatalogEntry["publicTier"];
  readonly serviceId?: string | null;
  readonly serviceName?: string | null;
  readonly way?: { readonly title: string; readonly summary: string };
}

export interface AddSourceListModel {
  readonly catalogLoading?: boolean;
  readonly accountsNotInCatalog: boolean;
  readonly catalogTransientlyUnavailable: boolean;
  readonly catalogUnavailableReason?: ConnectorInstallSnapshot["catalogUnavailableReason"];
  readonly existingAccountsUnavailable: boolean;
  readonly blocked: readonly AddSourceRow[];
  readonly rows: readonly AddSourceRow[];
}

export type KeyStorageReadiness =
  | { readonly state: "ready" | "unchecked" }
  | { readonly state: "needs_config"; readonly settings: readonly string[] };

export interface AddSourceListInput {
  readonly catalogLoading?: boolean;
  readonly existingAccountsUnavailable: boolean;
  readonly catalog: readonly ConnectorCatalogEntry[];
  readonly catalogTransientlyUnavailable: boolean;
  readonly catalogUnavailableReason?: ConnectorInstallSnapshot["catalogUnavailableReason"];
  /** Ids of the accounts the person already has, by connector key. */
  readonly existingConnectionIds: Readonly<Record<string, readonly string[]>>;
  /** Saved display name by connector key, for saved services that are no longer in the catalog. */
  readonly uncataloguedNames?: Readonly<Record<string, string>>;
  readonly keyStorage?: KeyStorageReadiness;
  /** `null` means the server has no install routes: no package facts exist. */
  readonly lifecycleFor: (entry: ConnectorCatalogEntry) => ConnectorInstallLifecycle | null;
}

/** The server's verdict says a sign-in service cannot be set up here now (a package to install is not a block). */
export function signInBlocked(entry: ConnectorCatalogEntry, packageNeedsInstall = false): boolean {
  const readiness = entry.readiness;
  // "install" is only a way forward while the console also sees the package as not installed: then the page gets it ready.
  return readiness !== null && readiness.browserBound && readiness.action !== "connect" && !(readiness.action === "install" && packageNeedsInstall);
}

export function addSourceHref(connectorKey: string): string {
  return `/data-sources/add/${encodeURIComponent(connectorKey)}`;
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
  return hasAddPath(entry, lifecycle, catalogTransientlyUnavailable, sourceSetupCardModel(entry, lifecycle, catalogTransientlyUnavailable));
}

function hasAddPath(
  entry: ConnectorCatalogEntry,
  lifecycle: ConnectorInstallLifecycle | null,
  catalogTransientlyUnavailable: boolean,
  card: SourceSetupCardModel,
): boolean {
  if (lifecycle?.browserSetupUnavailable || (sourceSetupAction(entry) === null && !card.setupAwaitsPackage)) {
    return false;
  }
  if (!catalogTransientlyUnavailable && isUninstallableCatalogEntry(entry, lifecycle)) {
    return false;
  }
  return !card.unavailable;
}

export function canBeAdded(
  entry: ConnectorCatalogEntry,
  lifecycle: ConnectorInstallLifecycle | null,
  catalogTransientlyUnavailable: boolean,
  keyStorage?: KeyStorageReadiness,
): boolean {
  return addSourceOffer(entry, lifecycle, catalogTransientlyUnavailable, keyStorage).block === null;
}

export function addSourceOffer(
  entry: ConnectorCatalogEntry,
  lifecycle: ConnectorInstallLifecycle | null,
  catalogTransientlyUnavailable: boolean,
  keyStorage?: KeyStorageReadiness,
): { readonly card: SourceSetupCardModel; readonly block: AddSourceBlock | null } {
  const card = sourceSetupCardModel(entry, lifecycle, catalogTransientlyUnavailable);
  const block = (kind: AddSourceBlockKind, settings?: readonly string[]) => ({
    card,
    block: addSourceBlockCopy(entry.displayName, kind, settings),
  });
  if (entry.readiness?.reason === "catalog_loading") {
    return { block: browserSetupBlock(entry.displayName, entry.readiness.reason), card };
  }
  if (entry.deploymentReadiness.state === "unchecked" || card.packageAvailabilityUnknown) return block("unchecked");
  if (entry.disposition === "provider_auth_deployment_blocked" && entry.deploymentReadiness.state === "needs_config") {
    return block("provider-settings");
  }
  if (lifecycle?.browserSetupUnavailable) {
    return block("browser-host");
  }
  if (signInBlocked(entry, card.packageNeedsInstall)) {
    return { block: browserSetupBlock(entry.displayName, entry.readiness?.reason ?? null), card };
  }
  if (hasAddPath(entry, lifecycle, catalogTransientlyUnavailable, card)) {
    if (isKeySetup(entry) || entry.requiresCredentialStorage) {
      if (keyStorage?.state === "needs_config") {
        return block(entry.singlePastedKey && !entry.requiresCredentialStorage ? "key-storage" : "sign-in-storage", keyStorage.settings);
      }
      if (keyStorage?.state === "unchecked") return block("unchecked");
    }
    return { block: null, card };
  }
  const hostBlock = lifecycle && connectorInstallHostBlock(lifecycle);
  if (hostBlock) {
    if (hostBlock.state === "unchecked") {
      return block("unchecked");
    }
    return block(entry.modality === "browser_bound" ? "browser-host" : "host");
  }
  switch (entry.disposition) {
    case "manual_upload_pending": {
      const offer = block("unsupported-import");
      const exportUrl = [entry.setupHelpUrl, ...entry.acquisitionPaths.map((path) => path.helpUrl)]
        .find((url) => url?.startsWith("https://"));
      return exportUrl ? { ...offer, block: { ...offer.block, links: [...offer.block.links, { href: exportUrl, label: "Open export instructions" }] } } : offer;
    }
    case "local_collector_unproven":
    case "provider_auth_proof_gated":
      if (entry.publicTier === "preview" || entry.publicTier === "development") return block("testing");
      return block("unsupported");
    case "browser_bound_runbook": return block("unsupported-browser");
    case "api_network_unsupported": return block("unsupported");
    default:
      return isUninstallableCatalogEntry(entry, lifecycle) && !catalogTransientlyUnavailable
        ? block("unsupported")
        : block("unchecked");
  }
}

export function isKeySetup(entry: ConnectorCatalogEntry): boolean {
  return entry.setupModality === "static_secret" && !browserBoundWithStoredCredentials(entry);
}

/** A connector that declares no way of connecting the list knows is `unspecified`: it keeps its place by name after the files. */
export function setupGroup(entry: ConnectorCatalogEntry): SetupGroup {
  if (entry.modality === "browser_bound" || entry.setupModality === "provider_authorization") return "sign-in";
  switch (entry.setupModality) {
    case "browser_bound": return "sign-in";
    case "static_secret": return "key";
    case "manual_or_upload": return "file";
    case "local_collector": return "computer";
    default: return "unspecified";
  }
}

const SETUP_METHOD: Readonly<Record<Exclude<SetupGroup, "key">, string | null>> = {
  "sign-in": "Sign in",
  file: "Import a file",
  unspecified: null,
  "computer": "Set up on your computer",
};

function setupMethod(entry: ConnectorCatalogEntry): string | null {
  const group = setupGroup(entry);
  if (group === "key") return entry.singlePastedKey ? keyCopy.picker : savedSignInCopy.picker;
  return SETUP_METHOD[group];
}

const WAY_TITLE = {
  browser: "From your signed-in browser",
  file: "From an export file",
  export: "Request a full export",
  token: "With an access token",
} as const;
const COLLISION_WAY_ORDER: readonly string[] = [WAY_TITLE.browser, WAY_TITLE.file, WAY_TITLE.export, WAY_TITLE.token];

function describeWay(entry: ConnectorCatalogEntry, group: SetupGroup): AddSourceRow["way"] {
  if (entry.modality === "browser_bound") {
    return entry.browserExport
      ? { title: WAY_TITLE.export, summary: "Sign in in your browser and wait for the service to prepare its export." }
      : { title: WAY_TITLE.browser, summary: "Copy records the service makes available in your browser session." };
  }
  if (group === "file") {
    return { title: WAY_TITLE.file, summary: "Choose a file you already exported from the service." };
  }
  if (group === "key" && entry.singlePastedKey) {
    return { title: WAY_TITLE.token, summary: "Copy the records your token allows." };
  }
  return undefined;
}

function visibleNameKey(displayName: string): string {
  return displayName.toLowerCase();
}

function wayRank(row: AddSourceRow): number {
  const title = row.collisionWay?.title;
  const rank = title ? COLLISION_WAY_ORDER.indexOf(title) : -1;
  return rank < 0 ? COLLISION_WAY_ORDER.length : rank;
}

/** The page of a data source the person already has (also where "You already have ..." links). */
export function existingSourceHref(connectorKey: string, connectionId: string): string {
  return `/data-sources/${encodeURIComponent(connectorKey)}?connection_id=${encodeURIComponent(connectionId)}`;
}

function compareByName(a: { displayName: string }, b: { displayName: string }): number {
  return a.displayName.localeCompare(b.displayName);
}

/** One alias choice for the list and every route that opens a service. */
export function selectCatalogAlias(
  aliases: readonly ConnectorCatalogEntry[],
  input: Omit<AddSourceListInput, "catalog" | "existingAccountsUnavailable">
): ConnectorCatalogEntry | null {
  return aliases.find((entry) => canBeAdded(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable, input.keyStorage))
    ?? aliases.find((entry) => isConnectableEntry(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable))
    ?? aliases.find((entry) => input.existingConnectionIds[entry.connectorKey]?.length)
    ?? aliases[0]
    ?? null;
}

export function buildAddSourceList(input: AddSourceListInput): AddSourceListModel {
  const rows: AddSourceRow[] = [];
  const blocked: AddSourceRow[] = [];
  const accounts = new Map<string, Map<string, string>>();
  for (const [key, ids] of Object.entries(input.existingConnectionIds)) {
    if (!ids.length) continue;
    const identity = connectorLookupKey(key);
    const group = accounts.get(identity) ?? new Map<string, string>();
    for (const id of ids) group.set(id, key);
    accounts.set(identity, group);
  }
  const groups = new Map<string, ConnectorCatalogEntry[]>();
  const byVisibleName = new Map<string, Set<string>>();
  for (const entry of input.catalog) {
    const identity = connectorLookupKey(entry.connectorKey);
    const displayName = formatConnectorNameForDisplay({ displayName: entry.displayName, connectorId: entry.connectorKey });
    const visible = visibleNameKey(displayName);
    const identities = byVisibleName.get(visible) ?? new Set<string>();
    identities.add(identity);
    byVisibleName.set(visible, identities);
    const group = groups.get(identity);
    if (group) group.push(entry);
    else groups.set(identity, [entry]);
  }
  for (const [identity, aliases] of groups) {
    // Keep a development alias from displacing a public alias in ordinary mode.
    const publicAliases = filterCatalogForDevelopmentVisibility(aliases, false);
    const visibleAliases = publicAliases.length ? publicAliases : aliases;
    const entry = selectCatalogAlias(visibleAliases, input)!;
    // Setup readiness selects the actionable variant, not the service identity.
    // A registry/bundled variant may omit metadata known by its catalog alias.
    const serviceIds = new Set(visibleAliases.flatMap((alias) => alias.serviceId ? [alias.serviceId] : []));
    const serviceId = entry.serviceId ?? (serviceIds.size === 1 ? serviceIds.values().next().value : undefined);
    const serviceName = entry.serviceName ?? visibleAliases.find(
      (alias) => serviceId && alias.serviceId === serviceId && alias.serviceName,
    )?.serviceName;
    const { block, card } = addSourceOffer(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable, input.keyStorage);
    const serviceAccounts = accounts.get(identity);
    const firstAccount = serviceAccounts?.entries().next().value;
    const accountCount = serviceAccounts?.size ?? 0;
    const method = setupMethod(entry);
    const group = setupGroup(entry);
    const way = describeWay(entry, group);
    const displayName = formatConnectorNameForDisplay({ displayName: entry.displayName, connectorId: entry.connectorKey });
    // Use the existing method when the catalog does not claim one of the four named ways (e.g. saved sign-in details).
    const collisionTitle = (byVisibleName.get(visibleNameKey(displayName))?.size ?? 0) > 1 ? way?.title ?? method : null;
    const action = block
      ? firstAccount && {
        href: accountCount > 1 ? "/data-sources" : existingSourceHref(firstAccount[1], firstAccount[0]),
        label: ADD_SOURCE_COPY.viewAccounts,
      }
      : { href: addSourceHref(entry.connectorKey), label: firstAccount ? ADD_SOURCE_COPY.addAnother : (method ?? ADD_SOURCE_COPY.openSetup) };
    const row: AddSourceRow = {
      accountCount,
      action: action ?? null,
      block,
      connectorKey: entry.connectorKey,
      displayName,
      ...(collisionTitle ? { collisionWay: { title: collisionTitle, accessibleName: `${displayName}, ${collisionTitle.toLowerCase()}` } } : {}),
      group,
      icon: entry.icon,
      method,
      publicTier: entry.publicTier,
      serviceId,
      serviceName,
      way,
    };
    // Keep known services visible when the catalog couldn't confirm a package.
    if (block && !firstAccount && !card.packageAvailabilityUnknown) blocked.push(row);
    else rows.push(row);
  }
  // A saved service that left the catalog has no entry to judge: it keeps its own row, by saved name, with its accounts.
  for (const [identity, serviceAccounts] of accounts) {
    if (groups.has(identity)) continue;
    const [firstId, connectorKey] = serviceAccounts.entries().next().value!;
    const accountCount = serviceAccounts.size;
    rows.push({
      accountCount,
      action: { href: accountCount > 1 ? "/data-sources" : existingSourceHref(connectorKey, firstId), label: ADD_SOURCE_COPY.viewAccounts },
      block: null,
      connectorKey,
      displayName: formatConnectorNameForDisplay({ displayName: input.uncataloguedNames?.[connectorKey] ?? connectorKey, connectorId: connectorKey }),
      group: "unspecified",
      icon: null,
      method: null,
      publicTier: "development",
    });
  }
  // Give a colliding name one setup-group position before sorting ways.
  // A pairwise override of the old comparator would not be transitive.
  const groupByVisibleName = new Map<string, number>();
  for (const row of rows) {
    if (!row.collisionWay) continue;
    const key = visibleNameKey(row.displayName);
    const rank = SETUP_GROUP_ORDER[row.group];
    groupByVisibleName.set(key, Math.min(rank, groupByVisibleName.get(key) ?? rank));
  }
  const position = (row: AddSourceRow) => row.collisionWay
    ? groupByVisibleName.get(visibleNameKey(row.displayName)) ?? SETUP_GROUP_ORDER[row.group]
    : SETUP_GROUP_ORDER[row.group];
  const nameThenWay = (a: AddSourceRow, b: AddSourceRow) => compareByName(a, b) || wayRank(a) - wayRank(b);
  rows.sort((a, b) => position(a) - position(b) || nameThenWay(a, b));
  // Name and way can both repeat (two variants of one service in developer mode): keep the catalog's own
  // label so a search can tell the rows apart, once it knows which rows are shown.
  const catalogLabelByKey = new Map(input.catalog.map((entry) => [entry.connectorKey, entry.displayName.trim() || entry.connectorKey]));
  const withCatalogLabel = (row: AddSourceRow): AddSourceRow => row.collisionWay
    ? { ...row, collisionWay: { ...row.collisionWay, catalogLabel: catalogLabelByKey.get(row.connectorKey) ?? row.connectorKey } }
    : row;
  rows.splice(0, rows.length, ...rows.map(withCatalogLabel));
  blocked.splice(0, blocked.length, ...blocked.map(withCatalogLabel));
  blocked.sort(nameThenWay);
  return {
    accountsNotInCatalog: [...accounts.keys()].some((key) => !groups.has(key)),
    blocked,
    catalogLoading: input.catalogLoading,
    catalogTransientlyUnavailable: input.catalogTransientlyUnavailable,
    catalogUnavailableReason: input.catalogUnavailableReason,
    existingAccountsUnavailable: input.existingAccountsUnavailable,
    rows,
  };
}

export type AddSourceSearchResult =
  | { readonly kind: "rows"; readonly rows: readonly AddSourceRow[]; readonly blocked: readonly AddSourceRow[] }
  | { readonly kind: "no-match"; readonly query: string };

/**
 * Rows of one name and way that are all shown need a line that tells them apart: the catalog's own label,
 * or the connector key when those labels repeat or only restate the name.
 */
function distinguishRepeatedWays(shownRows: readonly AddSourceRow[]): (row: AddSourceRow) => AddSourceRow {
  const nameAndWay = (row: AddSourceRow) => `${visibleNameKey(row.displayName)}\u0000${row.collisionWay?.title}`;
  const groups = new Map<string, AddSourceRow[]>();
  for (const row of shownRows) {
    if (row.collisionWay) groups.set(nameAndWay(row), [...(groups.get(nameAndWay(row)) ?? []), row]);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const raw = group.map((row) => row.collisionWay?.catalogLabel ?? row.connectorKey);
    const usable = raw.every((label, index) => label !== group[index]?.displayName) && new Set(raw).size === raw.length;
    group.forEach((row, index) => labels.set(row.connectorKey, usable ? raw[index] ?? row.connectorKey : row.connectorKey));
  }
  return (row) => {
    const distinguisher = labels.get(row.connectorKey);
    return row.collisionWay && distinguisher
      ? { ...row, collisionWay: { ...row.collisionWay, accessibleName: `${row.collisionWay.accessibleName}, ${distinguisher}`, distinguisher } }
      : row;
  };
}

export function searchAddSourceList(model: AddSourceListModel, query: string, developerMode = false): AddSourceSearchResult {
  const needle = query.trim().toLowerCase();
  const rank = (row: AddSourceRow) => {
    const names = [row.displayName, row.serviceName]
      .filter((label): label is string => typeof label === "string")
      .map((label) => label.toLowerCase());
    if (names.includes(needle)) return 4;
    if (names.some((name) => name.includes(needle))) return 3;
    const way = row.way?.title.toLowerCase();
    if (way === needle) return 2;
    return way?.includes(needle) ? 1 : 0;
  };
  const methodMatches = (row: AddSourceRow) => row.group === "file"
    ? needle.length >= 2 && ["file", "import", "csv"].some((keyword) => keyword.startsWith(needle))
    : row.method?.toLowerCase().includes(needle);
  const shown = (row: AddSourceRow) => row.accountCount > 0 || developerMode || row.publicTier !== "development";
  const distinguish = distinguishRepeatedWays([...model.rows, ...model.blocked].filter(shown));
  const matchingRows = (candidates: readonly AddSourceRow[]) => candidates.filter((row) => shown(row) && (rank(row) > 0 || methodMatches(row)))
    .map(distinguish)
    .sort((a, b) => rank(b) - rank(a));
  const rows = matchingRows(model.rows);
  const blocked = matchingRows(model.blocked);
  if (needle && rows.length === 0 && blocked.length === 0) return { kind: "no-match", query: query.trim() };
  return { blocked, kind: "rows", rows };
}

export const ADD_SOURCE_COPY = {
  accountsUnavailable: "Couldn't check your existing accounts.",
  backToSources: { href: "/data-sources", label: "Back to Data sources" },
  addAnother: "Add another account",
  clearSearch: "Clear search",
  empty: "No services are installed on this server yet.",
  heading: "Add a data source",
  lead: "Choose where to copy data from.",
  loadFailed: "Couldn't load the list of services.",
  catalogUnreachable: "DataConnect needs the internet to add a data source. Check your connection, then try again.",
  catalogBusy: "DataConnect is already checking the list of services.",
  catalogLoading: "Checking what can be installed…",
  computerSetup: "On your computer",
  computerSetupNote: "These run a short command on the computer that has the data.",
  openSetup: "Open setup",
  retry: "Try again",
  searchPlaceholder: "Search for a service",
  dataSourceUpdates: { href: "/settings/data-source-updates", label: "Open data source updates" },
  stale: "Showing the last available list.",
  unavailable: "Unavailable here",
  unavailableNote: "Check why each service is unavailable and follow the setup steps where shown.",
  viewAccounts: "View accounts",
} as const;

export function noMatchCopy(query: string): string {
  return `No services match ‘${query}’. Importing a file? Search for the service the file came from.`;
}
