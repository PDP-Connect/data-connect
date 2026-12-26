// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorCatalogEntry } from "./connection-catalog.ts";

/**
 * Whether Add offers a data source, however it is set up. Released and preview sources are always offered; one still in
 * development needs its switch. An unknown tier is never offered. The website reads this rule as well, so its list is the
 * app's (apps/site/src/app/catalog.ts).
 */
export function isConnectorTierShownInAdd(tier: ConnectorCatalogEntry["publicTier"], earlyFeatures: boolean): boolean {
  return tier === "supported" || tier === "preview" || (earlyFeatures && tier === "development");
}

/** Only a source still in development gets the note; a preview source counts as working, and an unknown tier proves nothing. */
export function earlyConnectorNotice(
  name: string,
  tier: ConnectorCatalogEntry["publicTier"] | null | undefined,
): string | null {
  return tier === "development" ? `${name} is an early data source. It may stop working.` : null;
}

/** The switch for sources in development only changes which catalog choices Add presents. */
export function filterCatalogForDevelopmentVisibility<T extends Pick<ConnectorCatalogEntry, "publicTier">>(
  catalog: readonly T[],
  developmentSources: boolean,
): T[] {
  return catalog.filter((entry) => isConnectorTierShownInAdd(entry.publicTier, developmentSources));
}
