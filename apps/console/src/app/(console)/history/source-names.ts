// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import { formatConnectorKeyForDisplay, humanizeFieldLabel, streamDisplayLabel } from "@pdpp/display";
import { connectionDisplayName, sourceAccountLabels, sourceConnectionDisplayName } from "../lib/connection-display-name.ts";
export interface HistorySource { interruptedRunId?: string; /** The source has a schedule that will run it again by itself. */ retryArmed?: boolean; /** The newest run of the source: only its row may promise a retry. */ lastRunId?: string | null; /** Which automatic try the newest run was, while it stopped because DataConnect could not save: with it the words tell a retry still coming from the last one failed. */ savingResumeTries?: number | null; /** How long a save may stall before a sync stops, in effect now: the stop's words name it. */ savingLimitMs?: number | null; /** The person reading is the owner of the runs listed. False for anyone else, such as an admin reading a member's history. Absent means not the owner: the words stay neutral until the page says it is. */ viewerIsRunOwner?: boolean; setupFailed?: boolean; currentKinds?: Record<string,ReturnType<typeof import("../lib/source-kind-line.ts").sourceKindLine>>; currentAnswer?: import("../lib/source-status-words.ts").SourceAnswer; currentState?: string; currentProblem?: boolean; id: string; connector: string; name: string; serviceName?:string; kinds?: { name:string; display?: {label?:string} }[] }
export function historySourceDetailHref(source?: HistorySource): string | undefined {
  return source && !source.setupFailed ? `/data-sources/${encodeURIComponent(source.id)}` : undefined;
}

export function sourceName(sources: HistorySource[], id: string | null, connector?: string | null): string {
  const known = sources.find(source => source.id === id);
  if (known?.name) { return connectionDisplayName(known.name, known.serviceName ?? known.name, known.connector); }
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

/** Name app reads by the same account label shown on Home and Explore. */
export const readSourceName = sourceName;

/** The sources Home has already read, in the shape the shared source names take. */
export function historySourcesOf(rows: readonly { connection_id: string; connector_id: string; connector_display_name?: string | null; display_name: string | null }[]): HistorySource[] {
  const disambiguators = sourceAccountLabels(rows);
  return rows.map(row => ({
    id: row.connection_id,
    connector: row.connector_id,
    name: sourceConnectionDisplayName(row, disambiguators.get(row.connection_id)),
    ...(row.connector_display_name ? { serviceName: row.connector_display_name } : {}),
  }));
}

