// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorCatalogEntry } from "../../../lib/connection-catalog.ts";
import type { AddSourceBlockKind } from "../../../sources/add/connect-copy.ts";

/**
 * Whether the owner catalog offers provider authorization for this connector.
 * The Add page links to this page from the same catalog entry (by its
 * disposition), so every connector the Add page sends here passes.
 */
export function supportsProviderAuth(catalog: readonly ConnectorCatalogEntry[], connectorId: string): boolean {
  const entry = catalog.find((candidate) => candidate.connectorKey === connectorId);
  return entry?.disposition === "provider_auth_connect" && entry.nextStepKind === "open_provider_auth";
}

/** Why a source the catalog does not offer this way cannot be signed in to, in the add page's own terms. */
export function providerAuthBlockKind(entry: ConnectorCatalogEntry | undefined): AddSourceBlockKind {
  if (entry?.deploymentReadiness.state === "unchecked") return "unchecked";
  return entry?.disposition === "provider_auth_deployment_blocked" ? "provider-settings" : "unsupported";
}
