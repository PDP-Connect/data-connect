// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorCatalogEntry } from "./connection-catalog.ts";

/** A published preview or development tier is Early; an unknown tier is not proof of maturity. */
export function isEarlyConnectorTier(tier: ConnectorCatalogEntry["publicTier"] | null | undefined): boolean {
  return tier === "preview" || tier === "development";
}

export function isConnectorTierShownInAdd(tier: ConnectorCatalogEntry["publicTier"], earlyFeatures: boolean): boolean {
  return tier === "supported" || (earlyFeatures && isEarlyConnectorTier(tier));
}

export function earlyConnectorNotice(
  name: string,
  tier: ConnectorCatalogEntry["publicTier"] | null | undefined,
): string | null {
  return isEarlyConnectorTier(tier) ? `${name} is an early data source. It may stop working.` : null;
}

/** The existing Early features switch only changes which catalog choices Add presents. */
export function filterCatalogForDevelopmentVisibility<T extends Pick<ConnectorCatalogEntry, "publicTier">>(
  catalog: readonly T[],
  developmentSources: boolean,
): T[] {
  return catalog.filter((entry) => isConnectorTierShownInAdd(entry.publicTier, developmentSources));
}
