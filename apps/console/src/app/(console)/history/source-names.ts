// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import { formatConnectorKeyForDisplay, humanizeFieldLabel, streamDisplayLabel } from "@pdpp/display";
import { connectionDisplayName, connectionNameDisambiguators } from "../lib/connection-display-name.ts";
export interface HistorySource { setupFailed?: boolean; currentKinds?: Record<string,ReturnType<typeof import("../lib/source-kind-line.ts").sourceKindLine>>; currentAnswer?: import("../lib/source-status-words.ts").SourceAnswer; currentState?: string; currentProblem?: boolean; id: string; connector: string; name: string; serviceName?:string; kinds?: { name:string; display?: {label?:string} }[] }
export function historySourceDetailHref(source?: HistorySource): string | undefined {
  return source && !source.setupFailed ? `/sources/${encodeURIComponent(source.id)}` : undefined;
}

export function sourceName(sources: HistorySource[], id: string | null, connector?: string | null): string {
  const known = sources.find(source => source.id === id)?.name;
  if (known) { return known; }
  const service = connector ?? sources.find(source=>canonicalConnectorKey(source.connector).replaceAll("_","-")===canonicalConnectorKey(id ?? "").replaceAll("_","-"))?.connector;
  if (service) { return connectionDisplayName(null,sources.find(source=>canonicalConnectorKey(source.connector).replaceAll("_","-")===canonicalConnectorKey(service).replaceAll("_","-"))?.serviceName ?? formatConnectorKeyForDisplay(formatConnectorKeyForDisplay(canonicalConnectorKey(service))),service); }
  return "Data source";
}

export function historyKindName(sources: HistorySource[], id: string | null, kind: string | null): string {
  if (!kind) { return "records"; }
  const entry = sources.find(source=>source.id===id || canonicalConnectorKey(source.connector).replaceAll("_","-")===canonicalConnectorKey(id ?? "").replaceAll("_","-"))?.kinds?.find(entry=>entry.name===kind);
  const label = streamDisplayLabel(kind,entry);
  return label === kind ? humanizeFieldLabel(kind) : label;
}

/**
 * A data source as an app's read names it: the service ("Gmail") when the person has one account for
 * it; with several, the service and a short account label ("Gmail (work-inbox)") to tell them apart.
 */
export function readSourceName(sources: HistorySource[], id: string | null, connector?: string | null): string {
  const known = sources.find(source => source.id === id);
  const service = known ? canonicalConnectorKey(known.connector) : connector ? canonicalConnectorKey(connector) : null;
  const accounts = service ? sources.filter(source => canonicalConnectorKey(source.connector) === service).length : 0;
  if (!known || accounts <= 1) { return known ? known.serviceName ?? known.name : sourceName(sources, id, connector); }
  const serviceName = known.serviceName ?? known.name;
  const parts = known.name.split(" - ");
  const account = parts.length > 1 ? parts[parts.length - 1]!.trim() : "";
  const short = account.length > ACCOUNT_LABEL_MAX ? `${account.slice(0, ACCOUNT_LABEL_MAX - 1).trimEnd()}…` : account;
  return account && account !== serviceName ? `${serviceName} (${short})` : known.name;
}

/** The sources Home has already read, in the shape the shared source names take. */
export function historySourcesOf(rows: readonly { connection_id: string; connector_id: string; connector_display_name?: string | null; display_name: string | null }[]): HistorySource[] {
  const disambiguators = connectionNameDisambiguators(rows);
  return rows.map(row => ({
    id: row.connection_id,
    connector: row.connector_id,
    name: connectionDisplayName(row.display_name, row.connector_display_name, row.connector_id, disambiguators.get(row.connection_id)),
    ...(row.connector_display_name ? { serviceName: row.connector_display_name } : {}),
  }));
}

/** A long account name (an email address) must not stretch a line that only needs to tell accounts apart. */
const ACCOUNT_LABEL_MAX = 24;
