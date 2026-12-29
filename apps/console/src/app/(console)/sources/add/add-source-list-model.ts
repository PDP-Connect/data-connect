// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatConnectorNameForDisplay } from "@pdpp/display";
import { dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import type { ConnectorIconLike } from "@pdpp/brand-react";
import type { ConnectorDefinition } from "../../lib/connector-definition.ts";
import type { ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import type { ConnectorInstallSnapshot } from "../../lib/connector-install-contract.ts";
import type { ConnectorInstallLifecycle } from "../../lib/connector-install-presentation.ts";
import { connectorInstallHostBlock, connectorLifecycleLookupKey, connectorLookupKey, isUninstallableCatalogEntry } from "../../lib/connector-install-presentation.ts";
import { browserBoundWithStoredCredentials, sourceSetupCardModel, sourceSetupGuidance, type SourceSetupCardModel } from "../../lib/source-setup-presentation.ts";

import { DEVELOPMENT_SOURCES_SWITCH } from "../../lib/early-feature-flags.ts";
import { filterCatalogForDevelopmentVisibility, isConnectorTierShownInAdd } from "../../lib/source-setup-development.ts";
import { addSourceBlockCopy, addWayWords, browserSetupBlock, type AddSourceBlock, type AddSourceBlockKind, type SetupLink } from "./connect-copy.ts";
import { compareNames } from "@pdpp/display/plain-words";

/** How a data source connects, from what its connector declares. The list is one A to Z list; only "computer" has its own block. */
export type SetupGroup = "sign-in" | "key" | "file" | "unspecified" | "computer";

export interface AddSourceRow {
  readonly accountCount: number;
  readonly accountHref?: string;
  readonly hasKnownAccounts?: boolean;
  readonly action: SetupLink | null;
  readonly block: AddSourceBlock | null;
  /** The name as supplied by the selected catalog entry. */
  readonly catalogLabel?: string;
  readonly connectorKey: string;
  readonly displayName: string;
  readonly definition?: ConnectorDefinition | undefined;
  readonly collisionWay?: {
    readonly title: string;
    readonly accessibleName: string;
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
  | {
    readonly state: "needs_config";
    readonly settings: readonly string[];
    /** The server's own answer about the person asking; only a confirmed `true` shows setup steps. */
    readonly youRunThisServer?: boolean;
  };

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
  if (lifecycle?.browserSetupUnavailable || card.setupPath === "absent") {
    return false;
  }
  if (!catalogTransientlyUnavailable && isUninstallableCatalogEntry(entry, lifecycle)) {
    return false;
  }
  return card.state !== "no_setup_path" && card.state !== "blocked";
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
    block: addSourceBlockCopy(entry.displayName, kind, settings, keyStorage?.state === "needs_config" && keyStorage.youRunThisServer === true),
  });
  if (entry.readiness?.reason === "catalog_loading") {
    return { block: browserSetupBlock(entry.displayName, entry.readiness.reason), card };
  }
  if (entry.deploymentReadiness.state === "unchecked" || card.state === "status_unknown") return block("unchecked");
  if (entry.disposition === "provider_auth_deployment_blocked" && entry.deploymentReadiness.state === "needs_config") {
    return block("provider-settings");
  }
  if (lifecycle?.browserSetupUnavailable) {
    return block("browser-host");
  }
  if (signInBlocked(entry, card.state === "needs_install")) {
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
      if (entry.publicTier === "development") {
        const offer = block("testing");
        return { card, block: { ...offer.block, message: sourceSetupGuidance(entry) } };
      }
      if (entry.publicTier === "preview") return block("testing");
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

/** A connector that declares no way of connecting the list knows is `unspecified`: it has no method line. */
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
  // The declared credential kind alone decides the words, here as on the connect
  // page: a key beside another value (an account id) still reads "Enter a key".
  if (group === "key") return addWayWords(entry.credentialKind);
  return SETUP_METHOD[group];
}

const WAY_TITLE = {
  browser: "From your signed-in browser",
  file: "From an export file",
  export: "Request a full export",
  token: "With a key",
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
    return { title: WAY_TITLE.token, summary: "Copy the records your key allows." };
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

/** The same owner-scoped exact snapshot supplies the count and destination. */
function existingAccountsHref(accounts: readonly (readonly [string, string])[]): string | undefined {
  const first = accounts[0];
  if (!first) return undefined;
  if (accounts.length === 1) return existingSourceHref(first[1], first[0]);
  const query = new URLSearchParams();
  for (const key of new Set(accounts.map(([, connectorKey]) => connectorKey))) query.append("source_connector", key);
  return `/data-sources?${query.toString()}`;
}

/** Names in A to Z order, ignoring case and reading numbers as numbers ("Library 2" before "Library 10"). */
function compareByName(a: { displayName: string }, b: { displayName: string }): number {
  return compareNames(a.displayName, b.displayName);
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

/** Separator aliases are useful for package lookup, not for joining two registered definitions. */
export function registeredDefinitionAliases(aliases: readonly ConnectorCatalogEntry[]): ConnectorCatalogEntry[] {
  return aliases.filter((entry) => entry.definition !== undefined);
}

export function exactRegisteredConnectorFamilies(catalog: readonly ConnectorCatalogEntry[]): ReadonlySet<string> {
  const firstKeys = new Map<string, string>();
  const split = new Set<string>();
  for (const entry of registeredDefinitionAliases(catalog)) {
    const alias = connectorLookupKey(entry.connectorKey);
    const firstKey = firstKeys.get(alias);
    if (firstKey !== undefined && firstKey !== entry.connectorKey) split.add(alias);
    else firstKeys.set(alias, entry.connectorKey);
  }
  return split;
}

export function buildAddSourceList(input: AddSourceListInput): AddSourceListModel {
  const rows: AddSourceRow[] = [];
  const blocked: AddSourceRow[] = [];
  const exactFamilies = exactRegisteredConnectorFamilies(input.catalog);
  const lookup = (key: string) => connectorLifecycleLookupKey(key, exactFamilies);
  const accounts = new Map<string, Map<string, string>>();
  for (const [key, ids] of Object.entries(input.existingConnectionIds)) {
    if (!ids.length) continue;
    const identity = lookup(key);
    const group = accounts.get(identity) ?? new Map<string, string>();
    for (const id of ids) group.set(id, key);
    accounts.set(identity, group);
  }
  const groups = new Map<string, ConnectorCatalogEntry[]>();
  const byVisibleName = new Map<string, Set<string>>();
  for (const entry of input.catalog) {
    const identity = lookup(entry.connectorKey);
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
    // Keep package-only aliases from displacing an exact server definition.
    const definitions = registeredDefinitionAliases(aliases);
    const candidates = definitions.length ? definitions : aliases;
    // A released connector stands for its service before a preview one, and either before one in development.
    const releasedAliases = candidates.filter((alias) => alias.publicTier === "supported");
    const offeredAliases = releasedAliases.length ? releasedAliases : filterCatalogForDevelopmentVisibility(candidates, false);
    const visibleAliases = offeredAliases.length ? offeredAliases : candidates;
    const entry = selectCatalogAlias(visibleAliases, input)!;
    // Package-only variants of one service may fill in display metadata, but
    // a registered row's name, link, and definition belong to the same entry.
    const serviceIds = new Set(visibleAliases.flatMap((alias) => alias.serviceId ? [alias.serviceId] : []));
    const serviceId = entry.serviceId ?? (!definitions.length && serviceIds.size === 1 ? serviceIds.values().next().value : undefined);
    const serviceName = entry.serviceName ?? (!definitions.length ? visibleAliases.find(
      (alias) => serviceId && alias.serviceId === serviceId && alias.serviceName,
    )?.serviceName : undefined);
    const { block, card } = addSourceOffer(entry, input.lifecycleFor(entry), input.catalogTransientlyUnavailable, input.keyStorage);
    const serviceAccounts = accounts.get(identity);
    const ownAccounts = definitions.length
      ? [...serviceAccounts?.entries() ?? []].filter(([, key]) => key === entry.connectorKey)
      : [...serviceAccounts?.entries() ?? []];
    const firstAccount = ownAccounts[0];
    const accountCount = input.existingAccountsUnavailable ? 0 : ownAccounts.length;
    const accountHref = firstAccount && (input.existingAccountsUnavailable
      ? existingSourceHref(firstAccount[1], firstAccount[0])
      : existingAccountsHref(ownAccounts));
    const method = setupMethod(entry);
    const group = setupGroup(entry);
    const way = describeWay(entry, group);
    const displayName = formatConnectorNameForDisplay({ displayName: entry.displayName, connectorId: entry.connectorKey });
    // Use the existing method when the catalog does not claim one of the four named ways (e.g. saved sign-in details).
    const collisionTitle = (byVisibleName.get(visibleNameKey(displayName))?.size ?? 0) > 1 ? way?.title ?? method : null;
    const viewAccounts = accountHref ? { href: accountHref, label: ADD_SOURCE_COPY.viewAccounts } : null;
    const action = block
      ? viewAccounts
      : { href: addSourceHref(entry.connectorKey), label: firstAccount ? ADD_SOURCE_COPY.addAnother : (method ?? ADD_SOURCE_COPY.openSetup) };
    const row: AddSourceRow = {
      accountCount,
      ...(accountHref ? { accountHref } : {}),
      hasKnownAccounts: ownAccounts.length > 0,
      action,
      block,
      catalogLabel: dataSourceServiceName({ display_name: entry.displayName }, entry.connectorKey),
      connectorKey: entry.connectorKey,
      definition: entry.definition,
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
    if (block && !firstAccount && card.state !== "status_unknown") blocked.push(row);
    else rows.push(row);
  }
  // A saved service that left the catalog has no entry to judge: it keeps its own row, by saved name, with its accounts.
  for (const [identity, serviceAccounts] of accounts) {
    if (groups.has(identity)) continue;
    const [firstId, connectorKey] = serviceAccounts.entries().next().value!;
    const accountCount = input.existingAccountsUnavailable ? 0 : serviceAccounts.size;
    const accountHref = (accountCount > 0 ? existingAccountsHref([...serviceAccounts]) : undefined)
      ?? existingSourceHref(connectorKey, firstId);
    rows.push({
      accountCount,
      accountHref,
      hasKnownAccounts: true,
      action: { href: accountHref, label: ADD_SOURCE_COPY.viewAccounts },
      block: null,
      connectorKey,
      displayName: formatConnectorNameForDisplay({ displayName: input.uncataloguedNames?.[connectorKey] ?? connectorKey, connectorId: connectorKey }),
      group: "unspecified",
      icon: null,
      method: null,
      publicTier: "development",
    });
  }
  const nameThenWay = (a: AddSourceRow, b: AddSourceRow) => compareByName(a, b) || wayRank(a) - wayRank(b);
  rows.sort(nameThenWay);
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
  | { readonly kind: "no-match"; readonly query: string }
  /** Data sources match, but only with the switch for sources in development on. */
  | { readonly kind: "hidden"; readonly query: string };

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
  // Each row is ranked at most once for this query: the match test, the ordering and the
  // hidden-match check all read the same score.
  const scores = new Map<AddSourceRow, number>();
  const scoreOf = (row: AddSourceRow) => {
    let score = scores.get(row);
    if (score === undefined) {
      score = rank(row);
      scores.set(row, score);
    }
    return score;
  };
  const methodMatches = (row: AddSourceRow) => row.group === "file"
    ? needle.length >= 2 && ["file", "import", "csv"].some((keyword) => keyword.startsWith(needle))
    : row.method?.toLowerCase().includes(needle);
  const offer = (row: AddSourceRow) => isConnectorTierShownInAdd(row.publicTier, developerMode);
  const shown = (row: AddSourceRow) => row.hasKnownAccounts || row.accountCount > 0 || offer(row);
  // Keep access to existing accounts, but don't offer a new connection while its switch is off.
  const project = (row: AddSourceRow): AddSourceRow => offer(row) ? row : {
    ...row, action: row.accountHref ? { href: row.accountHref, label: ADD_SOURCE_COPY.viewAccounts } : null,
  };
  const matchingRows = (candidates: readonly AddSourceRow[]) => {
    if (!needle) {
      // With no query every shown row matches: each has a display name, and every name contains
      // "". Only a row with an empty name ranks above the rest, so keep input order and move
      // those rows first, as the stable sort by rank did, without ranking or sorting.
      const emptyNamed: AddSourceRow[] = [];
      const named: AddSourceRow[] = [];
      for (const row of candidates) {
        if (shown(row)) (hasEmptyName(row) ? emptyNamed : named).push(project(row));
      }
      return emptyNamed.length ? [...emptyNamed, ...named] : named;
    }
    return candidates.filter((row) => shown(row) && (scoreOf(row) > 0 || methodMatches(row)))
      .sort((a, b) => scoreOf(b) - scoreOf(a))
      .map(project);
  };
  const rows = matchingRows(model.rows);
  const blocked = matchingRows(model.blocked);
  if (needle && rows.length === 0 && blocked.length === 0) {
    // Left out: blocked rows and unknown tiers, because the switch lets nobody add them.
    const hidden = model.rows.some((row) => scoreOf(row) > 0 && isConnectorTierShownInAdd(row.publicTier, true));
    return { kind: hidden ? "hidden" : "no-match", query: query.trim() };
  }
  return { blocked, kind: "rows", rows };
}

function hasEmptyName(row: AddSourceRow): boolean {
  return row.displayName === "" || row.serviceName === "";
}

/** The data sources Add offers to everyone, with no Early features switch on. */
export function offeredToEveryone(model: AddSourceListModel): readonly AddSourceRow[] {
  const result = searchAddSourceList(model, "");
  return result.kind === "rows" ? result.rows : [];
}

export const ADD_SOURCE_COPY = {
  accountsUnavailable: "Couldn’t check your existing accounts.",
  backToSources: { href: "/data-sources", label: "Back to Data sources" },
  addAnother: "Add another account",
  clearSearch: "Clear search",
  empty: "No data sources can be added yet.",
  heading: "Add a data source",
  lead: "Choose where to copy data from.",
  loadFailed: "Couldn’t load the list of data sources.",
  catalogUnreachable: "DataConnect needs the internet to add a data source. Check your connection, then try again.",
  catalogBusy: "DataConnect is already checking the list of data sources.",
  catalogLoading: "Checking what can be installed…",
  computerSetup: "On your computer",
  computerSetupNote: "These run a short command on the computer that has the data.",
  openSetup: "Open setup",
  retry: "Try again",
  searchPlaceholder: "Search for a data source",
  dataSourceUpdates: { href: "/settings/data-source-updates", label: "Open Data source updates" },
  stale: "Showing the last available list.",
  unavailable: "Unavailable here",
  unavailableNote: "Check why each data source is unavailable and follow the setup steps where shown.",
  viewAccount: "View account",
  viewAccounts: "View accounts",
} as const;

export function hiddenMatchCopy(query: string): string {
  return `Matches for ‘${query}’ are hidden. To see them, turn on “${DEVELOPMENT_SOURCES_SWITCH.label}” in`;
}

export function noMatchCopy(query: string): string {
  return `No data sources match ‘${query}’. Importing a file? Search for the data source the file came from.`;
}
