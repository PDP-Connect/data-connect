import { readServerData } from "../../lib/server-read.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { compareNames } from "@pdpp/display/plain-words";

import type { ConnectorUpdatesRead } from "../connector-updates-read.ts";
import { autoUpdateFor, isSkippedRelease, updateWaitsForPerson } from "../../lib/connector-auto-update-contract.ts";
import { connectorLookupKey } from "../../lib/connector-install-presentation.ts";
import type { SourceUpdateModel } from "./source-update-section.tsx";

type UpdateRead = () => Promise<ConnectorUpdatesRead>;

/** Build the update shown for this data source from its installed package and related accounts. */
export async function buildSourceUpdateModel(
  connectorId: string,
  sourceName: string,
  read: UpdateRead
): Promise<SourceUpdateModel | null | "unavailable"> {
  const result = await readServerData(Promise.resolve().then(read));
  if (!result.available) return "unavailable";
  const { autoUpdate = null, existingSources, snapshot } = result.data;
  if (!snapshot || existingSources.truncated) return null;

  const identity = connectorLookupKey(connectorId);
  const matches = (candidate: string | undefined) => Boolean(candidate && connectorLookupKey(candidate) === identity);
  const targets = snapshot.catalog.filter((entry) =>
    entry.latest && [entry.connector_id, entry.connector_key, entry.catalog_connector_id].some(matches)
  );
  const installed = snapshot.status.filter((entry) => matches(entry.connector_id));
  const target = targets[0];
  const current = installed.length === 1 ? installed[0] : undefined;
  const auto = autoUpdateFor(autoUpdate, connectorId, target?.connector_key, current?.connector_id);
  // A blocked source with no newer release has nothing to review and nothing to press, so the page says nothing.
  if (!target || !current || target.digest === current.digest ||
      new Set(targets.map((entry) => entry.digest)).size !== 1 || isSkippedRelease(auto, target.digest)) return null;

  // The same rule as the Settings row: an update that installs on its own shows nothing here.
  const { held, waits } = updateWaitsForPerson(autoUpdate, auto, target.digest);
  if (!waits) return null;

  const otherSources = Object.entries(existingSources.byConnector)
    .filter(([key]) => matches(key))
    .flatMap(([, sources]) => sources.map((source) => source.displayName))
    .filter((name) => name && name !== sourceName);

  return {
    // A kept list may name a release that has since been withdrawn or replaced.
    confirmed: !snapshot.catalogNotFresh,
    connectorKey: target.connector_key,
    currentVersion: current.version,
    held,
    ...(auto?.blocked ? { blocked: true } : {}),
    otherSources: [...new Set(otherSources)].sort(compareNames),
    targetDigest: target.digest,
    targetVersion: target.version,
  };
}
