// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { syncHistoryFallbackOutcome } from "@pdpp/display/run-status";
import { getRunStatus, getRunTimeline, listSyncHistory, getConnectionSetupStatus } from "../../lib/ref-client.ts";
import { getCurrentRunAssistance } from "../../lib/run-assistance.ts";
import { getRunProgress } from "../../lib/run-progress.ts";
import { classifyKnownGaps, extractKnownGapsFromEventData, setAsideGaps } from "../../lib/run-gaps.ts";
import { readPersonClock, readPersonLanguage } from "../../history/server-day.ts";
import { historyRange, zoneOfClock, type PersonZone } from "../../history/day-cut.ts";
import { loadHistorySources, sourceName } from "../../history/load-sources.ts";
import { historyKindName } from "../../history/source-names.ts";
import { syncDayPractice,historyPracticeSources,practiceNow,practiceEnabled } from "../../history/practice.ts";
import { setupHref } from "../../connect/status/[connectionId]/connect-status-links.ts";
import { resolveRunConnectionId } from "./run-detail-labels.ts";
import { getCollectedKinds, getCollectionTerminalEvent } from "./collected-kinds.ts";
import { isRunHandleActive } from "./run-terminal-status.ts";
import { oneSyncKindNames, oneSyncPractice, type OneSyncModel } from "./one-sync-model.ts";
import { runConnectorError } from "../../lib/sync-cause.ts";
export async function loadOneSync(id: string, params: Record<string,string | undefined>): Promise<{ model: OneSyncModel | null; offset: number; zone: PersonZone; language: string; now: number }> {
  const now = Date.now();
  const [clock, language] = await Promise.all([readPersonClock(), readPersonLanguage()]);
  const { offset } = clock;
  const zone = zoneOfClock(clock);
  if (practiceEnabled(params.demo)) {
    const model=oneSyncPractice(params.demo as string);
    if(params.demo==="history-sync") {
      const history=syncDayPractice("history-day",offset,practiceNow(params.day,offset),params.connection_id,params.fixture);
      const row=history.mode==="syncs" ? history.data.find(row=>row.id===id) : null;
      if(row){const sources=historyPracticeSources();Object.assign(model,{id,name:sourceName(sources,row.connection_id,row.connector_id),connector:row.connector_id,connection:row.connection_id,at:row.at,started:row.started_at,completed:row.completed_at,outcome:row.outcome,trigger:row.trigger,total:row.records,kinds:null,cause:row.cause,evidence:row.evidence,missing:row.missing?.map(gap=>({stream:gap.stream,name:historyKindName(sources,row.connection_id,gap.stream),canRetry:gap.retryable})) ?? []});}
    }
    return {model,offset,zone,language,now};
  }
  const [status,timeline,history,sources] = await Promise.all([
    getRunStatus(id), getRunTimeline(id, { newest: true, includeAssistance: true }),
    listSyncHistory({ ...historyRange(offset, now, zone), run_id: id, ...(params.connection_id ? { connection_id: params.connection_id } : {}) }),
    loadHistorySources(true, offset),
  ]);
  const persisted = history.mode === "syncs" ? history.data[0] : null;
  if (!((status || timeline ) || persisted)) { return { model: null, offset, zone, language, now }; }
  const events = timeline?.events ?? [];
  const connection = status?.connector_instance_id ?? persisted?.connection_id ?? resolveRunConnectionId(status, events);
  const connector = status?.connector_id ?? persisted?.connector_id ?? events.find(event => event.source?.connector_id)?.source?.connector_id ?? "";
  const currentSource = sources.find(source => source.id === connection);
  const settledOutcome = persisted?.outcome === "syncing" ? undefined : persisted?.outcome;
  const interrupted = currentSource?.interruptedRunId === id && !settledOutcome &&
    (status ? isRunHandleActive(status.status) : !timeline?.terminal_status);
  const active = !interrupted && (status ? isRunHandleActive(status.status) : persisted ? persisted.outcome === "syncing" : !timeline?.terminal_status);
  const assistance = active ? getCurrentRunAssistance(timeline?.assistance_events ?? events, false) : null;
  const outcome = interrupted ? "interrupted" : assistance && assistance.ownerAction !== "none" ? "needs_you" : active ? "syncing" : settledOutcome ?? syncHistoryFallbackOutcome(status?.status, timeline?.terminal_status);
  const terminal = getCollectionTerminalEvent(events);
  const kinds = getCollectedKinds(terminal);
  const knownGaps = extractKnownGapsFromEventData({ known_gaps: Array.isArray(status?.known_gaps) && status.known_gaps.length ? status.known_gaps : terminal?.data.known_gaps ?? status?.known_gaps }).gaps;
  const gaps = classifyKnownGaps(knownGaps).coverageGaps;
  const setAside = setAsideGaps(gaps).map(gap => (gap.stream ? currentSource?.kinds?.find(kind => kind.name === gap.stream)?.display?.label ?? null : null));
  const viewerIsRunOwner = persisted?.viewer_is_run_owner ?? false;
  const setup = connection && outcome === "failed" ? await getConnectionSetupStatus(connection) : null;
  return { offset, zone, language, now, model: { currentSource, id, name: sourceName(sources,connection,connector), connector, connection,
    at: status?.started_at ?? persisted?.started_at ?? events[0]?.occurred_at ?? null,
    started: status?.started_at ?? persisted?.started_at ?? null, completed: status?.completed_at ?? persisted?.completed_at ?? null,
    outcome, cause: status?.failure?.reason ?? status?.terminal_reason ?? persisted?.cause ?? null,
    evidence: {
      reason: persisted?.evidence?.reason ?? status?.failure?.reason ?? status?.terminal_reason,
      error: persisted?.evidence?.error ?? status?.failure?.connector_error_message ?? status?.failure?.message,
      connector_error: persisted?.evidence?.connector_error ?? runConnectorError(terminal?.data, status?.failure),
    },
    kindNames: oneSyncKindNames(sources,connection,[...(kinds ?? []).map(row=>row.kind),...Object.keys(currentSource?.currentKinds ?? {}),...knownGaps.flatMap(gap => gap.stream ? [gap.stream] : [])]),
    rawError: status?.failure?.connector_error_message ?? status?.failure?.message ?? null,
    trigger: persisted?.trigger ?? null, total: persisted?.records ?? (kinds ? kinds.reduce((n,k)=>n+k.count,0) : null), kinds,
    permanentlyRejected: status?.record_outcomes?.permanently_rejected ?? null,
    knownGaps, retryArmed: currentSource?.lastRunId === id && currentSource.retryArmed === true,
    // Old saved rows do not prove that a retry is armed. Prefer the richer evidence for the same raw stream.
    missing: (persisted?.missing ?? []).map(gap => ({ stream: gap.stream, name: historyKindName(sources,connection,gap.stream), canRetry: gap.retryable })), setAside, assistance,
    progress: outcome === "syncing" ? getRunProgress(events, Boolean(timeline && !timeline.truncated && !timeline.next_cursor), now) : null,
    retryHref: setup ? setupHref(setup) : connection ? `/data-sources/${encodeURIComponent(connection)}` : null,
    // Missing history owner context keeps the attribution neutral.
    viewerIsRunOwner,
    updateSignInHref: viewerIsRunOwner && setup?.setup_kind === "browser_session" && setup.status === "active"
      ? setupHref(setup, { repair: true }) : null,
  } };
}
