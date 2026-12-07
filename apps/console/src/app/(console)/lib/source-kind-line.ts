// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type {RefConnectorSummary} from "./ref-client.ts";
import {sourceStreamRecordCount} from "./source-record-count.ts";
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
  // A row says what is held, never what is missing: a gap is worded once, on the page's main line or in its Details.
  // The line is the held count alone: a receipt's tally of one sync is not a held count, and with no held count the line says no number.
  const line=count === null ? "Nothing yet" : count>0 ? recordCountLabel(count) : "None";
  // `held` is the measured held count alone: a receipt's tally of what one attempt copied is never a share's denominator.
  return {count:knownCount,held:count,copied,line,missing};
}

/** One closing line for the kinds that hold nothing, so they do not each take a row. Null when none are empty. */
export function emptyKindsLine(labels: readonly string[]): string | null {
  return labels.length === 0 ? null : `Nothing yet in ${joinHuman(labels.map((label) => label.replace(/^Your /, "your ")))}.`;
}

/** Where a kind goes on the source page: a row of its own, the closing "Nothing yet" line (only a measured zero), or nowhere (a held count that is not known makes no claim of emptiness). The measured held count alone places a kind: one sync's tally never does. */
export function kindPlacement(kind: { held: number | null; missing: boolean }): "row" | "empty" | "unknown" {
  if (kind.missing || (kind.held !== null && kind.held > 0)) return "row";
  return kind.held === 0 ? "empty" : "unknown";
}
