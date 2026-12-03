// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector run evidence and refresh-policy projection.
 *
 * Scope: owns connector run-summary lookups and manifest refresh-policy reads
 * used by schema/freshness projection and scheduler admission. It does not own
 * scheduler state, route mounting, or record visibility.
 *
 * Invariant: no import from index.js; this leaf imports spine reads directly.
 */

import { listSpineCorrelations } from "../lib/spine.ts";

export function getConnectorRunEvidenceConnectorId(storageBinding: unknown): string | null {
  const connectorId =
    storageBinding && typeof storageBinding === "object" && !Array.isArray(storageBinding)
      ? (storageBinding as { connector_id?: unknown }).connector_id
      : null;
  return typeof connectorId === "string" && connectorId ? connectorId : null;
}

async function latestRunSummary(filters: {
  readonly connectorId: string;
  readonly subjectId: string;
  readonly status: string | null;
  readonly connectorInstanceId?: string;
}): Promise<{ last_at: string; status: string } | null> {
  const { summaries } = await listSpineCorrelations("run", {
    limit: 1,
    sourceId: filters.connectorId,
    sourceKind: "connector",
    subjectId: filters.subjectId,
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.connectorInstanceId ? { connectorInstanceId: filters.connectorInstanceId } : {}),
  });
  const summary = summaries[0] || null;
  return summary ? { last_at: summary.last_at, status: summary.status } : null;
}

/** Latest run of one connection. A missing id means no evidence, never another connection's run. */
export async function getLatestConnectorRunSummary(
  connectorId: string | null | undefined,
  subjectId: string,
  status: string | null,
  connectorInstanceId: string | null | undefined
): Promise<{ last_at: string; status: string } | null> {
  if (!connectorId || !connectorInstanceId) {
    return null;
  }
  return latestRunSummary({ connectorId, connectorInstanceId, status, subjectId });
}

/** Latest run among the given connections only; none when the list is empty. */
export async function getLatestRunSummaryAmongConnections(
  connectorId: string | null | undefined,
  subjectId: string,
  status: string | null,
  connectorInstanceIds: readonly string[]
): Promise<{ last_at: string; status: string } | null> {
  // One query per connection: the spine filter takes a single instance id, and a
  // grant names few connections, so a multi-id filter is not worth a new code path.
  const summaries = await Promise.all(
    connectorInstanceIds.map((id) => getLatestConnectorRunSummary(connectorId, subjectId, status, id))
  );
  let latest: { last_at: string; status: string } | null = null;
  for (const summary of summaries) {
    if (summary && (!latest || Date.parse(summary.last_at) > Date.parse(latest.last_at))) {
      latest = summary;
    }
  }
  return latest;
}

/** Latest run of any of the person's connections of a connector, for callers that have no connection in scope. */
export async function getLatestRunSummaryAcrossConnections(
  connectorId: string | null | undefined,
  subjectId: string,
  status: string | null = null
): Promise<{ last_at: string; status: string } | null> {
  if (!connectorId) {
    return null;
  }
  return latestRunSummary({ connectorId, status, subjectId });
}

export function getManifestRefreshPolicy(manifest: Record<string, unknown> | null | undefined) {
  const capabilities = manifest?.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return null;
  }
  return (capabilities as Record<string, unknown>).refresh_policy ?? null;
}

export function getMaximumStalenessSeconds(refreshPolicy: unknown): number | null {
  if (!refreshPolicy || typeof refreshPolicy !== "object" || Array.isArray(refreshPolicy)) {
    return null;
  }
  const value = (refreshPolicy as Record<string, unknown>).maximum_staleness_seconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
