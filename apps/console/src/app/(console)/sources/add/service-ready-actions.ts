"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { addSourceOffer } from "./add-source-list-model.ts";
import { findCatalogEntry, readAddSourceCatalog } from "./add-source-catalog-read.ts";
import type { ReadinessCheck } from "./getting-ready.ts";
import { connectPageHref } from "./service-setup-href.ts";

/**
 * Re-reads the server and says whether the service can be connected now. The
 * connect page calls it while it waits for the server to register a service it
 * just got.
 */
export async function serviceReadinessAction(connectorKey: string): Promise<ReadinessCheck> {
  await requireDashboardAccess("/data-sources/add");
  const read = await readAddSourceCatalog({ checkKeyStorage: true, connectorKey, withAccounts: false });
  const entry = findCatalogEntry(read, connectorKey);
  // A catalog read that failed for now lists no packages, so a service known only
  // from its package is missing: nothing shows it is underway, so ask for a retry.
  if (!entry) return read.catalogTransientlyUnavailable ? { state: "retry" } : { state: "waiting" };
  const { block, card } = addSourceOffer(entry, read.lifecycleFor(entry), read.catalogTransientlyUnavailable, read.keyStorage);
  if (block?.autoCheck) return { state: "waiting" };
  if (block) return { state: block.links.length ? "blocked" : "retry" };
  if (card.setupAction) return { href: connectPageHref(entry, card.setupAction.href), state: "ready" };
  const install = card.installModel;
  if (install?.action?.kind === "install") {
    return { state: "install", target: { connectorId: install.connectorId, digest: install.action.digest } };
  }
  return { state: "waiting" };
}
