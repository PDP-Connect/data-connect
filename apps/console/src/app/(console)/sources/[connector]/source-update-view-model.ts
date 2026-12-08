import { readServerData } from "../../lib/server-read.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorUpdatesRead } from "../connector-updates-read.ts";
import { autoUpdateFor } from "../../lib/connector-auto-update-contract.ts";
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
  const blockedNotice = (key: string, currentVersion: string | null = null): SourceUpdateModel => ({
    blocked: true,
    connectorKey: key,
    currentVersion,
    otherSources: [],
    reviewOnly: true,
    targetVersion: null,
  });
  const blockedById = autoUpdateFor(autoUpdate, connectorId)?.blocked;
  if (!snapshot || existingSources.truncated) return blockedById ? blockedNotice(connectorId) : null;

  const identity = connectorLookupKey(connectorId);
  const matches = (candidate: string | undefined) => Boolean(candidate && connectorLookupKey(candidate) === identity);
  const targets = snapshot.catalog.filter((entry) =>
    entry.latest && [entry.connector_id, entry.connector_key, entry.catalog_connector_id].some(matches)
  );
  const installed = snapshot.status.filter((entry) => matches(entry.connector_id));
  const target = targets[0];
  const current = installed.length === 1 ? installed[0] : undefined;
  const auto = autoUpdateFor(autoUpdate, connectorId, target?.connector_key, current?.connector_id);
  // Keep the warning visible even without a verified new release. Never render an unbound Update button.
  const noOffer = auto?.blocked ? blockedNotice(target?.connector_key ?? connectorId, current?.version ?? null) : null;
  if (!target || !current || target.digest === current.digest ||
      new Set(targets.map((entry) => entry.digest)).size !== 1 || auto?.skippedDigests.includes(target.digest)) return noOffer;

  // A held release or a blocked automatic update needs the person's review.
  const held = auto?.held && auto.held.digest === target.digest ? auto.held : null;
  if (autoUpdate?.enabled === true && !held && !auto?.blocked) return null;

  const otherSources = Object.entries(existingSources.byConnector)
    .filter(([key]) => matches(key))
    .flatMap(([, sources]) => sources.map((source) => source.displayName))
    .filter((name) => name && name !== sourceName);

  return {
    connectorKey: target.connector_key,
    currentVersion: current.version,
    held,
    ...(auto?.blocked ? { blocked: true } : {}),
    targetDigest: target.digest,
    otherSources: [...new Set(otherSources)].sort((a, b) => a.localeCompare(b)),
    targetVersion: target.version,
  };
}
