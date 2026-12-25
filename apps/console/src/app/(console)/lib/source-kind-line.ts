// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type {RefConnectorSummary} from "./ref-client.ts";
import {sourceStreamRecordCount} from "./source-record-count.ts";
import {joinHuman} from "./join-human.ts";
import {recordCountLabel} from "./record-count-label.ts";
import {savedCount} from "./saved-count.ts";
import {KIND_NOT_COPIED} from "./not-copied-words.ts";
/** `count` is null when no count is known (the line says "Nothing yet"); a measured zero is 0 (the line says "None"). A held count is distinct from records copied by one attempt (which may repeat records). */
export function sourceKindLine(source:Pick<RefConnectorSummary,"stream_records"|"collection_report"|"last_run"> & {connector_display_name?:string|null},kind:string) {
  const record=source.stream_records?.find(row=>row.stream===kind);
  const report=source.collection_report?.find(row=>row.stream===kind);
  const count=record ? sourceStreamRecordCount(record) : null;
  const receipt=source.last_run?.collection_facts?.streams.find(row=>row.stream===kind);
  const copied=Math.max(savedCount(report),savedCount(receipt));
  let knownCount:number|null=count;
  if ((knownCount ?? 0) === 0 && copied > 0) { knownCount=copied; }
  const missing=Boolean(report && ["retryable_gap","terminal_gap","gaps","partial"].includes(report.coverage_condition)) || Boolean(source.last_run?.known_gaps?.some(gap=>typeof gap === "object" && gap !== null && "stream" in gap && gap.stream===kind));
  // A row says what is held, never what is missing: a gap is worded once, on the page's main line or in its Details.
  const line=knownCount === null ? "Nothing yet" : knownCount>0 ? recordCountLabel(knownCount) : missing ? KIND_NOT_COPIED : "None";
  // `held` is the measured held count alone: a receipt's tally of what one attempt copied is never a share's denominator.
  return {count:knownCount,held:count,copied,line,missing};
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

/**
 * True only when every kind holds a measured zero. A kind with records, a gap or a count that is not known yet
 * means the page cannot say it has no records, and a source with no kinds makes no claim either way.
 */
export function sourceHasNoRecords(source: Parameters<typeof sourceKindLine>[0], kinds: readonly string[]): boolean {
  return kinds.length > 0 && kinds.every((kind) => kindPlacement(sourceKindLine(source, kind)) === "empty");
}
