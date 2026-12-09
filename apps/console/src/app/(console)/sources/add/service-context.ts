// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { formatConnectorKeyForDisplay } from "@pdpp/display";
import { existingSourcesForConnector } from "../../components/existing-sources-by-connector.ts";
import { findCatalogEntry, readAddSourceCatalog } from "./add-source-catalog-read.ts";
import { findManifestForConnectorId } from "../lib/relationships.ts";
import type { ConnectorManifest } from "../../lib/rs-client.ts";
import type { ConnectorDefinition } from "../../lib/connector-definition.ts";
import type { ExistingAccount } from "./connect-parts.tsx";

/** What every connect page needs to name the service and note what the person already has. */
export interface ServiceContext {
  readonly accounts: readonly ExistingAccount[];
  readonly displayName: string;
  readonly definition?: ConnectorDefinition | undefined;
  readonly icon: ConnectorIconLike | null | undefined;
  readonly tier: string | null;
  readonly manifest?: ConnectorManifest;
}

/**
 * Reads are best effort: a page that cannot learn the tier or the existing
 * accounts still shows its form; it just omits the notes that depend on them.
 */
export async function loadServiceContext(connectorKey: string, fallbackName?: string | null): Promise<ServiceContext> {
  const [read, accounts] = await Promise.all([
    readAddSourceCatalog({ withAccounts: false }),
    existingSourcesForConnector(connectorKey),
  ]);
  const entry = read ? findCatalogEntry(read, connectorKey) : null;
  return {
    accounts: accounts.map((account) => ({ connectionId: account.connectionId, displayName: account.displayName })),
    definition: entry?.definition,
    displayName: entry?.displayName ?? fallbackName ?? formatConnectorKeyForDisplay(connectorKey),
    icon: entry?.icon,
    manifest: findManifestForConnectorId(read?.manifests ?? [], connectorKey),
    tier: entry?.publicTier ?? null,
  };
}
