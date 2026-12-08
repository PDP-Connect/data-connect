// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isSetupFailedSource } from "@pdpp/display";
import type {RefConnectorSummary,RefConnectorIdentitySummary} from "../lib/ref-client.ts";
import {isOwnerRecordKind} from "../lib/source-record-label.ts";
import {sourceKindLine} from "../lib/source-kind-line.ts";
import {knownStreamRecordCount} from "../lib/stream-evidence-state.ts";
import {scheduleArmed,sourceAnswer} from "../lib/source-status-words.ts";
import type {HistorySource} from "./source-names.ts";
const FINAL_STOP = /\.$/;
/** History keeps the past event and the present answer as separate facts. */
export function currentSourceWords(row:RefConnectorSummary,source:HistorySource,_sources:HistorySource[],offset?:number,now=new Date()) {
  const setupFailed = isSetupFailedSource(row);
  const status = sourceAnswer(row, { now, offset, streams: source.kinds });
  const answer = setupFailed ? { ...status, action: null, needsYou: false } : status;
  const interruptedRunId = row.last_run?.terminal_reason === "orphaned_started_run" ? row.last_run.run_id : undefined;
  const currentKinds = Object.fromEntries(row.streams.filter(kind=>isOwnerRecordKind(kind,row.connector_id)).map(kind => {
    const tally = row.stream_records?.find(record => record.stream === kind);
    // A copied receipt can describe repeated records. Only current stored evidence supports a source total.
    const storedCount = tally && (tally.count_state === "known" || tally.count_state === "known_zero")
      ? knownStreamRecordCount(tally) : null;
    const line = sourceKindLine(row, kind);
    return [kind, storedCount === null ? line : { ...line, storedCount }] as const;
  }));
  return {setupFailed,interruptedRunId,retryArmed:scheduleArmed(row,now),lastRunId:row.last_run?.run_id ?? null,currentKinds,currentAnswer:answer,currentProblem:answer.problem,
    currentState:`Now: ${answer.words.replace(FINAL_STOP,"")}.${answer.action ? ` See ${source.name} for the next step.` : ""}`};
}
export function applyCurrentSourceWords(rows:(RefConnectorSummary|RefConnectorIdentitySummary)[],sources:HistorySource[],offset?:number) {
  const now=new Date();
  for(const row of rows) {
    if(!("connection_health" in row)) { continue; }
    const source=sources.find(candidate=>candidate.id===(row.connector_instance_id || row.connection_id));
    if(source) { Object.assign(source,currentSourceWords(row,source,sources,offset,now)); }
  }
}
