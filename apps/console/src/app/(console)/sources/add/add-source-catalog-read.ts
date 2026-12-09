// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { unstable_rethrow } from "next/navigation";
import { buildOwnerConnectorCatalog, type ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import { buildConnectorIconMap, catalogEntryIcon } from "../../lib/connector-icon-map.ts";
import type { ConnectorInstallSnapshot } from "../../lib/connector-install-contract.ts";
import type { ConnectorInstallLifecycle } from "../../lib/connector-install-presentation.ts";
import { buildConnectorInstallLifecycleByConnector, connectorLifecycleLookupKey, connectorLookupKey } from "../../lib/connector-install-presentation.ts";
import { getStaticSecretSetup } from "../../lib/ref-client.ts";
import { type ConnectorManifest, listConnectorManifests, listOwnerConnectorTemplates } from "../../lib/rs-client.ts";
import { isConfirmedAdmin } from "../../connect/server-address.ts";
import { loadServerAddress } from "../../connect/load-server-address.ts";
import { getConnectorInstallSnapshot } from "../connector-updates-read.ts";
import type { ConnectorAutoUpdateView } from "../../lib/connector-auto-update-contract.ts";
import { getConnectorAutoUpdate } from "../../lib/connector-install-client.ts";
import { canBeAdded, exactRegisteredConnectorFamilies, isKeySetup, type KeyStorageReadiness, registeredDefinitionAliases, selectCatalogAlias } from "./add-source-list-model.ts";
import { readInstalledSourceCatalog } from "./installed-source-catalog.ts";

export interface AddSourceCatalogRead {
  /** The automatic-update switch and held, skipped and dated updates; absent when the server could not say. */
  readonly autoUpdate?: ConnectorAutoUpdateView | null;
  readonly catalog: readonly ConnectorCatalogEntry[];
  readonly manifests?: readonly ConnectorManifest[];
  readonly catalogLoading?: boolean;
  readonly packageInventoryIncomplete?: boolean;
  /** Set when the list is the server's kept copy; `fetchedAt` is null when there is no copy time. */
  readonly catalogNotFresh: { readonly fetchedAt: string | null } | null;
  readonly catalogTransientlyUnavailable: boolean;
  readonly catalogUnavailableReason?: ConnectorInstallSnapshot["catalogUnavailableReason"];
  readonly existingAccountsUnavailable: boolean;
  /** Number of accounts the person already has, by connector key. Empty when that read failed. */
  readonly existingConnectionCounts: Readonly<Record<string, number>>;
  /** Ids of those accounts, by connector key. Empty when that read failed. */
  readonly existingConnectionIds: Readonly<Record<string, readonly string[]>>;
  /** Saved display name by connector key, for accounts whose service is not in the catalog. */
  readonly uncataloguedNames?: Readonly<Record<string, string>>;
  readonly keyStorage?: KeyStorageReadiness;
  readonly lifecycleFor: (entry: ConnectorCatalogEntry) => ConnectorInstallLifecycle | null;
}

/**
 * One read of the facts the add flow needs: the catalog, the package state of
 * each entry and the accounts the person already has. Shared by the list and
 * the connect page so both judge "can this be connected" from the same facts.
 */
export async function readAddSourceCatalog({
  boundedCatalog = false,
  preferKept = false,
  withAccounts = true,
  withAutoUpdate = false,
  checkKeyStorage = false,
  connectorKey,
  retryToken,
}: { boundedCatalog?: boolean; preferKept?: boolean; checkKeyStorage?: boolean; withAccounts?: boolean; withAutoUpdate?: boolean; connectorKey?: string; retryToken?: string } = {}): Promise<AddSourceCatalogRead> {
  // `null` snapshot means a reference server that predates the install routes.
  const [manifests, templates, installSnapshot, autoUpdate] = await Promise.all([
    listConnectorManifests(),
    listOwnerConnectorTemplates(),
    getConnectorInstallSnapshot({ allowUnknownStatus: true, boundedCatalog, retryToken, preferKept }),
    // A server that predates automatic updates, or one that cannot answer, reads as "not known": updates then wait for the person.
    withAutoUpdate ? getConnectorAutoUpdate().catch((error) => { unstable_rethrow(error); return null; }) : null,
  ]);
  const connectorIcons = await buildConnectorIconMap(manifests, templates);
  const catalog = buildOwnerConnectorCatalog(manifests, templates, installSnapshot?.catalog ?? []).map((entry) => ({
    ...entry,
    icon: catalogEntryIcon(entry, connectorIcons),
  }));
  const exactFamilies = exactRegisteredConnectorFamilies(catalog);
  const lifecycleKey = (key: string) => connectorLifecycleLookupKey(key, exactFamilies);
  const lifecycleByConnector = installSnapshot
    ? buildConnectorInstallLifecycleByConnector(installSnapshot.catalog, installSnapshot.status, exactFamilies)
    : null;
  const setupAvailability = installSnapshot?.setupAvailability;
  const lifecycleFor: AddSourceCatalogRead["lifecycleFor"] = (entry) => {
    if (lifecycleByConnector === null) {
      return null;
    }
    const lifecycle = lifecycleByConnector[lifecycleKey(entry.connectorKey)] ?? { catalog: null, installed: null };
    return {
      ...lifecycle,
      ...(entry.modality === "browser_bound" && setupAvailability?.browser === false ? { browserSetupUnavailable: true } : {}),
      ...(installSnapshot?.statusUnavailable ? { installedStateUnknown: true } : {}),
    };
  };
  const catalogTransientlyUnavailable = installSnapshot?.catalogUnavailableReason !== undefined || installSnapshot?.catalogLoading === true;
  const candidates = connectorKey
    ? catalog.filter((entry) => lifecycleKey(entry.connectorKey) === lifecycleKey(connectorKey))
    : catalog;
  const [existing, keyStorage] = await Promise.all([
    withAccounts
      ? readInstalledSourceCatalog(catalog.map((entry) => entry.connectorKey)).catch((error) => { unstable_rethrow(error); return null; })
      : null,
    checkKeyStorage
      ? readKeyStorage(candidates, lifecycleFor, catalogTransientlyUnavailable, setupAvailability?.credentialStorage)
      : undefined,
  ]);
  const accountIds = new Map<string, string[]>(
    Object.entries(existing?.byConnector ?? {}).map(([key, links]) => [key, links.map((link) => link.connectionId)])
  );
  const uncataloguedNames: Record<string, string> = {};
  for (const source of existing?.uncataloguedSources ?? []) {
    const ids = accountIds.get(source.connectorId) ?? [];
    ids.push(source.connectionId);
    accountIds.set(source.connectorId, ids);
    uncataloguedNames[source.connectorId] ??= source.displayName;
  }
  return {
    autoUpdate,
    catalog,
    manifests,
    catalogLoading: installSnapshot?.catalogLoading,
    packageInventoryIncomplete: installSnapshot === null || installSnapshot.statusUnavailable === true || (installSnapshot.skippedEntries ?? 0) > 0,
    catalogNotFresh: catalogTransientlyUnavailable ? null : installSnapshot?.catalogNotFresh ?? null,
    catalogTransientlyUnavailable,
    catalogUnavailableReason: installSnapshot?.catalogUnavailableReason,
    existingAccountsUnavailable: withAccounts && (existing === null || existing.truncated),
    existingConnectionCounts: Object.fromEntries(
      [...accountIds].map(([key, ids]) => [key, ids.length])
    ),
    existingConnectionIds: Object.fromEntries(accountIds),
    uncataloguedNames,
    keyStorage,
    lifecycleFor,
  };
}

/** Missing storage is the server's to fix: the server says whether the person asking runs it (read only when it matters). */
async function storageNeedsConfig(settings: readonly string[]): Promise<KeyStorageReadiness> {
  return { settings, state: "needs_config", youRunThisServer: isConfirmedAdmin(await loadServerAddress()) };
}

/** The setup endpoint reports the same server-wide encryption readiness for every key service. */
async function readKeyStorage(
  catalog: readonly ConnectorCatalogEntry[],
  lifecycleFor: AddSourceCatalogRead["lifecycleFor"],
  catalogTransientlyUnavailable: boolean,
  credentialStorageReady?: boolean,
): Promise<KeyStorageReadiness | undefined> {
  if (credentialStorageReady === true) {
    return { state: "ready" };
  }
  const sample = catalog.find((entry) =>
    entry.registrationStatus === "registered" &&
    (isKeySetup(entry) || entry.requiresCredentialStorage) &&
    canBeAdded(entry, lifecycleFor(entry), catalogTransientlyUnavailable)
  );
  if (!sample) {
    return credentialStorageReady === false ? storageNeedsConfig([]) : undefined;
  }
  try {
    const { deployment_readiness: readiness } = await getStaticSecretSetup(sample.connectorKey);
    if (readiness.state === "ready") return { state: "ready" };
    if (readiness.state === "needs_config") {
      return storageNeedsConfig(readiness.blockers.map((blocker) => blocker.key));
    }
  } catch (error) {
    unstable_rethrow(error);
  }
  return credentialStorageReady === false ? storageNeedsConfig([]) : { state: "unchecked" };
}

/** The entry for one service, matching the way the install catalog spells keys. */
export function findCatalogEntry(
  read: Pick<AddSourceCatalogRead, "catalog" | "lifecycleFor" | "catalogTransientlyUnavailable" | "existingConnectionIds" | "keyStorage">,
  connectorKey: string
): ConnectorCatalogEntry | null {
  const wanted = connectorLookupKey(connectorKey);
  const aliases = read.catalog.filter((entry) => connectorLookupKey(entry.connectorKey) === wanted);
  const definitions = registeredDefinitionAliases(aliases);
  const exact = definitions.filter((entry) => entry.connectorKey === connectorKey);
  const split = exactRegisteredConnectorFamilies(aliases).has(wanted);
  // A legacy route spelling can still open one unambiguous alias. It cannot
  // choose between two independently registered definitions.
  const candidates = exact.length ? exact
    : split ? aliases.filter((entry) => entry.connectorKey === connectorKey)
    : definitions.length ? definitions : aliases;
  const developmentEntry = candidates.find((entry) => entry.connectorKey === connectorKey && entry.publicTier === "development");
  const publicAliases = candidates.filter((entry) => entry.publicTier !== "development");
  return developmentEntry ?? selectCatalogAlias(publicAliases.length ? publicAliases : candidates, read);
}
