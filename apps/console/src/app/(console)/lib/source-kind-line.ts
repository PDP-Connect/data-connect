// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type {RefConnectorSummary} from "./ref-client.ts";
import {sourceStreamRecordCount} from "./source-record-count.ts";
import {resolveSyncCause} from "./sync-cause.ts";
import {joinHuman} from "./join-human.ts";
import {recordCountLabel} from "./record-count-label.ts";
/** `count` is null when no count is known (the line says "Nothing yet"); a measured zero is 0 (the line says "None"). A held count is distinct from records copied by one attempt (which may repeat records). */
export function sourceKindLine(source:Pick<RefConnectorSummary,"stream_records"|"collection_report"|"last_run"> & {connector_display_name?:string|null},kind:string) {
  const record=source.stream_records?.find(row=>row.stream===kind);
  const report=source.collection_report?.find(row=>row.stream===kind);
  const count=record ? sourceStreamRecordCount(record) : null;
  const receipt=source.last_run?.collection_facts?.streams.find(row=>row.stream===kind);
  const copied=Math.max(typeof report?.collected === "number" ? report.collected : 0,receipt?.collected ?? 0);
  let knownCount:number|null=count;
  if ((knownCount ?? 0) === 0 && copied > 0) { knownCount=copied; }
  const missing=Boolean(report && ["retryable_gap","terminal_gap","gaps","partial"].includes(report.coverage_condition)) || Boolean(source.last_run?.known_gaps?.some(gap=>typeof gap === "object" && gap !== null && "stream" in gap && gap.stream===kind));
  const gaps=(Array.isArray(source.last_run?.known_gaps) ? source.last_run?.known_gaps ?? [] : []).filter(gap=>typeof gap === "object" && gap !== null && "stream" in gap && gap.stream===kind);
  const cause=gaps.length>0 ? resolveSyncCause({connector_error:gaps},source.connector_display_name || "The service") : null;
  const because=cause?.known ? ` ${cause.sentence}` : "";
  // No count is "Nothing yet", never "Not counted yet": a kind with no saved record has nothing to show. A measured zero is "None".
  let line=knownCount === null ? "Nothing yet" : "None";
  if (knownCount !== null && knownCount>0) { line=`${recordCountLabel(knownCount)}${missing ? ` so far. Some are not copied.${because}` : ""}`; }
  else if(missing) { line=`Not copied.${because}`; }
  return {count:knownCount,line,missing};
}

/** One closing line for the kinds that hold nothing, so they do not each take a row. Null when none are empty. */
export function emptyKindsLine(labels: readonly string[]): string | null {
  return labels.length === 0 ? null : `Nothing yet in ${joinHuman(labels.map((label) => label.replace(/^Your /, "your ")))}.`;
}

/** Where a kind goes on the source page: a row of its own, the closing "Nothing yet" line (only a measured zero), or nowhere (a count that is not known makes no claim of emptiness). */
export function kindPlacement(kind: { count: number | null; missing: boolean }): "row" | "empty" | "unknown" {
  if (kind.missing || (kind.count !== null && kind.count > 0)) return "row";
  return kind.count === 0 ? "empty" : "unknown";
}
