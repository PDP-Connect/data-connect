// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { getRunStatus, getRunTimeline, listSyncHistory, getConnectionSetupStatus } from "../../lib/ref-client.ts";
import { getCurrentRunAssistance } from "../../lib/run-assistance.ts";
import { classifyKnownGaps, extractKnownGapsFromEventData, setAsideGaps } from "../../lib/run-gaps.ts";
import { readPersonLanguage, readPersonOffset } from "../../history/server-day.ts";
import { historyRange } from "../../history/day-cut.ts";
import { loadHistorySources, sourceName } from "../../history/load-sources.ts";
import { historyKindName } from "../../history/source-names.ts";
import { syncDayPractice,historyPracticeSources,practiceNow,practiceEnabled } from "../../history/practice.ts";
import { setupHref } from "../../connect/status/[connectionId]/connect-status-links.ts";
import { resolveRunConnectionId } from "./run-detail-labels.ts";
import { getCollectedKinds, getCollectionTerminalEvent } from "./collected-kinds.ts";
import { isRunHandleActive } from "./run-terminal-status.ts";
import { resolveSyncCause } from "../../lib/sync-cause.ts";
import { oneSyncKindNames, oneSyncPractice, recordKindName, type OneSyncModel } from "./one-sync-model.ts";
/** The plain cause a gap names, or null when DataConnect has no words for it. */
function gapCauseSentence(gap: { message?: string | null; reason?: string | null }, name: string): string | null {
  const cause = resolveSyncCause({ error: gap.message ?? null, reason: gap.reason ?? null }, name);
  return cause.known ? cause.sentence : null;
}

export async function loadOneSync(id: string, params: Record<string,string | undefined>): Promise<{ model: OneSyncModel | null; offset: number; language: string }> {
  const offset = await readPersonOffset();
  const language = await readPersonLanguage();
  if (practiceEnabled(params.demo)) {
    const model=oneSyncPractice(params.demo as string);
    if(params.demo==="history-sync") {
      const history=syncDayPractice("history-day",offset,practiceNow(params.day,offset),params.connection_id,params.fixture);
      const row=history.mode==="syncs" ? history.data.find(row=>row.id===id) : null;
      if(row){const sources=historyPracticeSources();Object.assign(model,{id,name:sourceName(sources,row.connection_id,row.connector_id),connector:row.connector_id,connection:row.connection_id,at:row.at,started:row.started_at,completed:row.completed_at,outcome:row.outcome,trigger:row.trigger,total:row.records,kinds:null,cause:row.cause,evidence:row.evidence,missing:row.missing?.map(gap=>({name:historyKindName(sources,row.connection_id,gap.stream),canRetry:gap.retryable})) ?? []});}
    }
    return {model,offset,language};
  }
  const [status,timeline,history,sources] = await Promise.all([
    getRunStatus(id), getRunTimeline(id),
    listSyncHistory({ ...historyRange(offset), run_id: id, ...(params.connection_id ? { connection_id: params.connection_id } : {}) }),
    loadHistorySources(true,offset,language),
  ]);
  const persisted = history.mode === "syncs" ? history.data[0] : null;
  if (!((status || timeline ) || persisted)) { return { model: null, offset, language }; }
  const events = timeline?.events ?? [];
  const connection = status?.connector_instance_id ?? persisted?.connection_id ?? resolveRunConnectionId(status, events);
  const connector = status?.connector_id ?? persisted?.connector_id ?? events.find(event => event.source?.connector_id)?.source?.connector_id ?? "";
  const currentSource = sources.find(source => source.id === connection);
  const settledOutcome = persisted?.outcome === "syncing" ? undefined : persisted?.outcome;
  const interrupted = currentSource?.interruptedRunId === id && !settledOutcome &&
    (status ? isRunHandleActive(status.status) : !timeline?.terminal_status);
  const active = !interrupted && (status ? isRunHandleActive(status.status) : persisted ? persisted.outcome === "syncing" : !timeline?.terminal_status);
  const assistance = active ? getCurrentRunAssistance(events) : null;
  const outcome = interrupted ? "interrupted" : assistance && assistance.ownerAction !== "none" ? "needs_you" : active ? "syncing" : settledOutcome ?? (status?.status === "completed" || timeline?.terminal_status === "completed" ? "finished" : status?.status === "cancelled" ? "stopped" : status?.status === "abandoned" ? "interrupted" : ["deferred","surface_failed"].includes(status?.status ?? "") ? "could_not_start" : "failed");
  const terminal = getCollectionTerminalEvent(events);
  const kinds = getCollectedKinds(terminal);
  const gaps = classifyKnownGaps(extractKnownGapsFromEventData({ known_gaps: status?.known_gaps ?? terminal?.data.known_gaps }).gaps).coverageGaps;
  const setAside = setAsideGaps(gaps).map(gap => (gap.stream ? currentSource?.kinds?.find(kind => kind.name === gap.stream)?.display?.label ?? null : null));
  const viewerIsRunOwner = persisted?.viewer_is_run_owner ?? false;
  const setup = connection && outcome === "failed" ? await getConnectionSetupStatus(connection) : null;
  return { offset, language, model: { currentSource, id, name: sourceName(sources,connection,connector), connector, connection,
    at: status?.started_at ?? persisted?.started_at ?? events[0]?.occurred_at ?? null,
    started: status?.started_at ?? persisted?.started_at ?? null, completed: status?.completed_at ?? persisted?.completed_at ?? null,
    outcome, cause: status?.failure?.reason ?? status?.terminal_reason ?? persisted?.cause ?? null,
    evidence: persisted?.evidence ?? {reason:status?.failure?.reason ?? status?.terminal_reason, error:status?.failure?.connector_error_message ?? status?.failure?.message, connector_error:status?.failure?.connector_error_message},
    kindNames: oneSyncKindNames(sources,connection,[...(kinds ?? []).map(row=>row.kind),...Object.keys(currentSource?.currentKinds ?? {})]),
    rawError: status?.failure?.connector_error_message ?? status?.failure?.message ?? null,
    trigger: persisted?.trigger ?? null, total: persisted?.records ?? (kinds ? kinds.reduce((n,k)=>n+k.count,0) : null), kinds,
    // The run's own gap evidence and the persisted list are two readings of the same gaps: show the
    // union, so a present-but-empty persisted list never hides a gap the run recorded, and a gap
    // with no stream still shows ("records").
    // A kind keeps the cause the run's own gap recorded when the persisted row has none.
    missing: [...[
      ...gaps.map(gap => ({ name: historyKindName(sources,connection,gap.stream ?? null), canRetry: gap.recovery_hint?.retryable === true, reason: gapCauseSentence(gap, sourceName(sources,connection,connector)) })),
      ...(persisted?.missing ?? []).map(gap => ({ name: historyKindName(sources,connection,gap.stream), canRetry: gap.retryable, reason: null as string | null })),
    ].reduce((byName, row) => byName.set(row.name, { ...row, reason: row.reason ?? byName.get(row.name)?.reason ?? null }), new Map<string, { name: string; canRetry: boolean; reason: string | null }>()).values()], setAside, assistance,
    retryHref: setup ? setupHref(setup) : connection ? `/data-sources/${encodeURIComponent(connection)}` : null,
    // Missing history owner context keeps the attribution neutral.
    viewerIsRunOwner,
    updateSignInHref: viewerIsRunOwner && setup?.setup_kind === "browser_session" && setup.status === "active"
      ? setupHref(setup, { repair: true }) : null,
  } };
}
