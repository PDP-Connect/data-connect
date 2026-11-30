// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {NOT_COUNTED_YET} from "@pdpp/operator-ui/lib/storage-footprint";
import type {RefConnectorSummary} from "./ref-client.ts";
import {sourceStreamRecordCount} from "./source-record-count.ts";
import {resolveSyncCause} from "./sync-cause.ts";
import {recordCountLabel} from "./record-count-label.ts";
/** `count` is null when no count is known; a measured zero is 0. A held count is distinct from records copied by one attempt (which may repeat records). */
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
  let line=knownCount === null ? NOT_COUNTED_YET : "None yet";
  if (knownCount !== null && knownCount>0) { line=`${recordCountLabel(knownCount)}${missing ? ` so far. Some are not copied.${because}` : ""}`; }
  else if(missing) { line=`Not copied.${because}`; }
  return {count:knownCount,line,missing};
}
