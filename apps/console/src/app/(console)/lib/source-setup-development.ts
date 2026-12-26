// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorCatalogEntry } from "./connection-catalog.ts";

/** A published preview or development tier is Early; an unknown tier is not proof of maturity. */
export function isEarlyConnectorTier(tier: ConnectorCatalogEntry["publicTier"] | null | undefined): boolean {
  return tier === "preview" || tier === "development";
}

/** Released and preview sources are always offered; one still in development needs its switch. An unknown tier is never offered. */
export function isConnectorTierShownInAdd(tier: ConnectorCatalogEntry["publicTier"], earlyFeatures: boolean): boolean {
  return tier === "supported" || tier === "preview" || (earlyFeatures && tier === "development");
}

/**
 * Whether Add offers a data source to someone with these switches. A source set up on the person's own computer needs the device
 * sources switch too. The website reads this rule as well, so its list is the app's (apps/site/src/app/catalog.ts).
 */
export function isSourceOfferedInAdd(
  source: { readonly tier: ConnectorCatalogEntry["publicTier"]; readonly onThisComputer: boolean },
  switches: { readonly earlyFeatures: boolean; readonly deviceSources: boolean },
): boolean {
  return isConnectorTierShownInAdd(source.tier, switches.earlyFeatures) && (switches.deviceSources || !source.onThisComputer);
}

export function earlyConnectorNotice(
  name: string,
  tier: ConnectorCatalogEntry["publicTier"] | null | undefined,
): string | null {
  return isEarlyConnectorTier(tier) ? `${name} is an early data source. It may stop working.` : null;
}

/** The switch for sources in development only changes which catalog choices Add presents. */
export function filterCatalogForDevelopmentVisibility<T extends Pick<ConnectorCatalogEntry, "publicTier">>(
  catalog: readonly T[],
  developmentSources: boolean,
): T[] {
  return catalog.filter((entry) => isConnectorTierShownInAdd(entry.publicTier, developmentSources));
}
