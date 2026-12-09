// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import { formatConnectorKeyForDisplay, humanizeFieldLabel, streamDisplayLabel, type ConnectionNameRow } from "@pdpp/display";
import { personDate } from "./day-cut.ts";
import { connectionDisplayName, connectionPresentationNames, type SourcePresentationName } from "../lib/connection-display-name.ts";
export interface HistorySource { latestGapClasses?: ReturnType<typeof import("../lib/source-status-words.ts").sourceGapClasses>; interruptedRunId?: string; /** The source has a schedule that will run it again by itself. */ retryArmed?: boolean; /** The newest run of the source: only its row may promise a retry. */ lastRunId?: string | null; /** Which automatic try the newest run was, while it stopped because DataConnect could not save: with it the words tell a retry still coming from the last one failed. */ savingResumeTries?: number | null; /** How long a save may stall before a sync stops, in effect now: the stop's words name it. */ savingLimitMs?: number | null; /** The person reading is the owner of the runs listed. False for anyone else, such as an admin reading a member's history. Absent means not the owner: the words stay neutral until the page says it is. */ viewerIsRunOwner?: boolean; setupFailed?: boolean; currentKinds?: Record<string,ReturnType<typeof import("../lib/source-kind-line.ts").sourceKindLine>>; storedTotal?: number | null; currentAnswer?: import("../lib/source-status-words.ts").SourceAnswer; currentState?: string; currentProblem?: boolean; id: string; connector: string; name: string; presentation?: SourcePresentationName; serviceName?:string; /** The source address the connector's manifest declares in the registry (`manifest.source.id`), such as "https://registry.pdpp.dev/sources/whatsapp". Reads recorded under that address belong to this source. */ declaredSourceId?: string; kinds?: { name:string; display?: {label?:string}; coverage_policy?: string }[] }
export function historySourceDetailHref(source?: HistorySource): string | undefined {
  return source && !source.setupFailed ? `/data-sources/${encodeURIComponent(source.id)}` : undefined;
}

/**
 * The service an id names: a connector key, or the registry address of a connector. The rule is
 * `canonicalConnectorKey`'s and nothing else's. Any other address stays whole, so it names only
 * itself: two registries can both call a source "whatsapp".
 */
export function serviceKey(id: string | null | undefined): string {
  return canonicalConnectorKey(id ?? "").replaceAll("_", "-");
}

/**
 * Whether `id` names this source: its connector in any spelling `serviceKey` accepts, or the source
 * address its manifest declares in the registry. A source address is an alias the registry gave
 * the connector, resolved through `declaredSourceId`, never read off the end of an address.
 */
function namesSource(source: HistorySource, id: string | null | undefined): boolean {
  if (!id) return false;
  return serviceKey(source.connector) === serviceKey(id) || source.declaredSourceId === id;
}

export function sourceName(sources: HistorySource[], id: string | null, connector?: string | null): string {
  const known = sources.find(source => source.id === id);
  if (known?.presentation) return known.presentation.line;
  if (known?.name) { return connectionDisplayName(known.name, known.serviceName ?? known.name, known.connector); }
  const sameService = sources.find(source => namesSource(source, connector ?? id));
  const service = sameService?.connector ?? connector;
  if (service) {
    return connectionDisplayName(null, sameService?.serviceName ?? formatConnectorKeyForDisplay(formatConnectorKeyForDisplay(canonicalConnectorKey(service))), service);
  }
  return "Data source";
}

/** Plain service name for a sentence about the service, never the saved account caption. */
export function historyServiceName(sources: readonly HistorySource[], id: string | null, connector?: string | null): string {
  const known = sources.find(source => source.id === id) ?? sources.find(source => namesSource(source, connector ?? id));
  const service = known?.connector ?? connector;
  return service
    ? connectionDisplayName(null, known?.serviceName ?? known?.presentation?.title ?? formatConnectorKeyForDisplay(canonicalConnectorKey(service)), service)
    : "Data source";
}

export function historyKindName(sources: HistorySource[], id: string | null, kind: string | null): string {
  if (!kind) { return "records"; }
  const entry = sources.find(source=>source.id===id || namesSource(source,id))?.kinds?.find(entry=>entry.name===kind);
  const label = streamDisplayLabel(kind,entry);
  return label === kind ? humanizeFieldLabel(kind) : label;
}

/** Name app reads by the same account label shown on Home and Explore. */
export const readSourceName = sourceName;

/** The sources Home has already read, in the shape the shared source names take. */
export function historySourcesOf(rows: readonly ConnectionNameRow[]): HistorySource[] {
  const names = connectionPresentationNames(rows, at => personDate(at, 0, "en-US"));
  return rows.map(row => ({
    id: row.connection_id,
    connector: row.connector_id,
    name: names.get(row.connection_id)?.line ?? "Data source",
    ...(names.get(row.connection_id) ? { presentation: names.get(row.connection_id)! } : {}),
    ...(row.connector_display_name ? { serviceName: row.connector_display_name } : {}),
  }));
}

