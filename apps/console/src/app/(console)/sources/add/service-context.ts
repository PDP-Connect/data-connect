// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { formatConnectorKeyForDisplay } from "@pdpp/display";
import { streamsOffAtFirst } from "pdpp-reference-implementation/off-at-first";
import { existingSourcesForConnector } from "../../components/existing-sources-by-connector.ts";
import { findCatalogEntry, readAddSourceCatalog } from "./add-source-catalog-read.ts";
import { findManifestForConnectorId } from "../lib/relationships.ts";
import { type OwnerStreamDeclaration, sourceRecordLabelInSentence } from "../../lib/source-record-label.ts";
import type { ConnectorManifest } from "../../lib/rs-client.ts";
import type { ConnectorDefinition } from "../../lib/connector-definition.ts";
import type { ExistingAccount } from "./connect-parts.tsx";

/** The streams a new source copies from its first sync on. */
export function copiedStreams(manifest: ConnectorManifest | null | undefined): string[] {
  const off = streamsOffAtFirst(manifest);
  return (manifest?.streams ?? []).map((stream) => stream.name).filter((name) => !off.includes(name));
}

/** What every connect page needs to name the service and note what the person already has. */
export interface ServiceContext {
  readonly accounts: readonly ExistingAccount[];
  readonly displayName: string;
  readonly definition?: ConnectorDefinition | undefined;
  readonly icon: ConnectorIconLike | null | undefined;
  readonly tier: string | null;
  readonly manifest?: ConnectorManifest;
  /** The kinds a new source of this service starts without, in the middle of a sentence. */
  readonly offAtFirst: readonly string[];
}

export function kindsOffAtFirst(manifest: ConnectorManifest | null | undefined): string[] {
  const streams = (manifest?.streams ?? []) as readonly OwnerStreamDeclaration[];
  return streamsOffAtFirst(manifest).map((name) => sourceRecordLabelInSentence(name, streams));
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
  const manifest = findManifestForConnectorId(read?.manifests ?? [], connectorKey);
  return {
    accounts: accounts.map((account) => ({ connectionId: account.connectionId, displayName: account.displayName })),
    definition: entry?.definition,
    displayName: entry?.displayName ?? fallbackName ?? formatConnectorKeyForDisplay(connectorKey),
    icon: entry?.icon,
    manifest,
    offAtFirst: kindsOffAtFirst(manifest),
    tier: entry?.publicTier ?? null,
  };
}
