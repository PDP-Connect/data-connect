// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { compareNames } from "@pdpp/display/plain-words";

import type { ConnectorUpdatesRead } from "../connector-updates-read.ts";
import { readServerData } from "../../lib/server-read.ts";
import { buildOwnerConnectorCatalog } from "../../lib/connection-catalog.ts";
import { buildPackageRows } from "../../settings/packages/package-rows-model.ts";
import { buildConnectorInstallLifecycleByConnector, catalogForSource, connectorLifecycleLookupKey, connectorLookupKey, exactConnectorFamilies } from "../../lib/connector-install-presentation.ts";
import type { SourceUpdateModel } from "./source-update-section.tsx";

type UpdateRead = () => Promise<ConnectorUpdatesRead>;

/** Build the update shown for this data source from its installed package and related accounts. */
export async function buildSourceUpdateModel(
  connectorId: string,
  sourceName: string,
  read: UpdateRead
): Promise<SourceUpdateModel | null | "unavailable"> {
  const result = await readServerData(Promise.resolve().then(read), () => true);
  if (!result.available) return "unavailable";
  const { autoUpdate = null, exactFamilies, existingSources, registrationUnavailable, snapshot } = result.data;
  if (!snapshot) return null;
  if (snapshot.statusUnavailable) return "unavailable";
  if (registrationUnavailable) {
    // Each row's connector ID identifies its package; alternate catalog keys
    // on that same row are aliases, not separate evidence of a second package.
    const observedFamilies = exactConnectorFamilies([
      ...snapshot.status.map((entry) => entry.connector_id),
      ...snapshot.catalog.map((entry) => entry.connector_id),
    ]);
    if (observedFamilies.has(connectorLookupKey(connectorId))) return "unavailable";
  }

  const lookup = (key: string) => connectorLifecycleLookupKey(key, exactFamilies);
  const identity = lookup(connectorId);
  const matches = (candidate: string | undefined) => Boolean(candidate && lookup(candidate) === identity);
  // Use the same install target, host checks, skipped releases and holds as Settings.
  // Limit the presentation work to this service even when the catalog has thousands of releases.
  const installed = snapshot.status.filter((entry) => matches(entry.connector_id));
  if (installed.length !== 1) return null;
  if (snapshot.catalogUnavailableReason || snapshot.catalogLoading) return "unavailable";
  const catalog = catalogForSource(snapshot.catalog, connectorId, exactFamilies);
  const lifecycle = buildConnectorInstallLifecycleByConnector(catalog, installed, exactFamilies);
  const offers = buildPackageRows({
    autoUpdate,
    exactFamilies,
    catalog: buildOwnerConnectorCatalog([], [], catalog),
    existingConnectionCounts: {},
    lifecycleFor: (entry) => lifecycle[lookup(entry.connectorKey)] ?? null,
  }).filter((row) => row.canUpdate);
  const offer = offers[0];
  if (offers.length !== 1 || !offer?.updateDigest || !offer.updateTo) return null;

  const otherSources = Object.entries(existingSources.byConnector)
    .filter(([key]) => matches(key))
    .flatMap(([, sources]) => sources.map((source) => source.displayName))
    .filter((name) => name && name !== sourceName);

  return {
    // A kept list may name a release that has since been withdrawn or replaced.
    confirmed: !snapshot.catalogNotFresh,
    connectorKey: offer.connectorKey,
    currentVersion: offer.version,
    held: offer.held,
    ...(!offer.needsYou ? { automatic: true } : {}),
    ...(existingSources.truncated ? { accountsIncomplete: true } : {}),
    ...(offer.blocked ? { blocked: true } : {}),
    otherSources: [...new Set(otherSources)].sort(compareNames),
    targetDigest: offer.updateDigest,
    targetVersion: offer.updateTo,
  };
}
