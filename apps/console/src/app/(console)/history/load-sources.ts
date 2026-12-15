// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { applyCurrentSourceWords } from "./current-source-words.ts";
import { connectionDisplayName, connectionPresentationNames } from "../lib/connection-display-name.ts";
import { findManifestForConnectorId } from "../sources/lib/relationships.ts";
import { listConnectorManifests } from "../lib/rs-client.ts";
import { listConnectorSummaries } from "../lib/ref-client.ts";
import { personDate } from "./day-cut.ts";
import { readPersonDateSettings } from "./server-day.ts";
import type { HistorySource } from "./source-names.ts";
export { sourceName, type HistorySource } from "./source-names.ts";
/** The source address the registry declares for the connector, as an optional field. */
function declaredSourceIdOf(manifests: Awaited<ReturnType<typeof listConnectorManifests>>, connectorId: string): { declaredSourceId?: string } {
  const declared = findManifestForConnectorId(manifests, connectorId)?.source?.id;
  return declared ? { declaredSourceId: declared } : {};
}
export async function loadHistorySources(current = false, offset?:number): Promise<HistorySource[]> {
  const sources: HistorySource[] = [];
  const allRows: (import("../lib/ref-client.ts").RefConnectorSummary|import("../lib/ref-client.ts").RefConnectorIdentitySummary)[] = [];
  const [manifests, { language, zone }] = await Promise.all([listConnectorManifests(), readPersonDateSettings()]);
  const now = Date.now();
  let cursor: string | undefined;
  do {
    const page = current
      ? await listConnectorSummaries({ sourcesVisibility:true, limit:100, ...(cursor ? {cursor} : {}) })
      : await listConnectorSummaries({ profile: "identity_inventory", limit:100, ...(cursor ? {cursor} : {}) });
    allRows.push(...page.data);
    sources.push(...page.data.map(row => ({ id: row.connector_instance_id || row.connection_id, connector: row.connector_id,
      name: connectionDisplayName(row.display_name, row.connector_display_name, row.connector_id), serviceName:row.connector_display_name ?? findManifestForConnectorId(manifests,row.connector_id)?.display_name, ...declaredSourceIdOf(manifests,row.connector_id), kinds: findManifestForConnectorId(manifests,row.connector_id)?.streams, viewerIsRunOwner: row.viewer_is_run_owner === true })));
    cursor = page.has_more ? page.next_cursor ?? undefined : undefined;
  } while (cursor);
  const byInstance = new Map(sources.map(source => [source.id, source]));
  const byConnection = new Map(allRows.map(row => [row.connection_id, byInstance.get(row.connector_instance_id || row.connection_id)]));
  const visibleRows = allRows.map(row => ({
    ...row,
    connector_display_name: row.connector_display_name ?? byConnection.get(row.connection_id)?.serviceName ?? null,
  }));
  const names = connectionPresentationNames(visibleRows, date => personDate(date, zone, language, now));
  for (const [id, presentation] of names) {
    const source = byConnection.get(id);
    if (source) Object.assign(source, { name: presentation.line, presentation });
  }
  if(current) { applyCurrentSourceWords(allRows,sources,offset); }
  return sources;
}
