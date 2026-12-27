// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { loadHistoryRuns } from "./load-history-runs.ts";
import { withCurrentSourceState } from "./current-source-state.ts";
import { syncDayProblem } from "./daily-syncs-view.tsx";
import { listSyncHistory } from "../lib/ref-client.ts";
import { currentRunsOrUnread } from "./current-runs.ts";
import { visibleDays, historyRange } from "../history/day-cut.ts";
import { loadHistorySources } from "../history/load-sources.ts";
import { readPersonDateSettings, readPersonOffset } from "../history/server-day.ts";
import { practiceEnabled, syncPractice } from "../history/practice.ts";
export async function loadSyncHistory(params: Record<string,string | undefined>) {
  const [offset, {language, zone}] = await Promise.all([readPersonOffset(), readPersonDateSettings()]);
  const dateNow = Date.now();
  const onlyProblems = params.only_problems === "true";
  if (practiceEnabled(params.demo)) {
    const model = syncPractice(params.demo as string,offset);
    if (model.history.mode === "days") { model.history.data = model.history.data.filter(row => (!params.connection_id || row.connection_id === params.connection_id) && (!onlyProblems || syncDayProblem(row))); }
    if(model.history.mode==="days") {
      const days=visibleDays(model.history.data,10_000);const selected=days.filter(day=>(!params.before || day<params.before) && (!params.date || day<=params.date));const shown=selected.slice(0,7);
      model.history.first_day=days.at(-1) ?? null;model.history.before_day=selected.length>7?shown.at(-1) ?? null:null;
      model.history.data=model.history.data.filter(row=>shown.includes(row.day));
    }
    if (params.connection_id) { model.now = []; }
    const {days, ...shownRuns} = loadHistoryRuns(model.history.mode === "days" ? model.history.data : [],offset,params.demo,onlyProblems);
    if(model.history.mode==="days") { model.history.data=days; }
    return { ...model, nowUnread: false, offset, zone: offset, dateNow, language, ...shownRuns };
  }
  const sourcesRead = loadHistorySources(true,offset);
  const [history,sources,current] = await Promise.all([
    listSyncHistory({ ...historyRange(offset, dateNow, zone), days: 7, with_syncs: true, ...(params.before ? {before:params.before} : {}), ...(params.date ? {last:params.date} : {}), ...(params.connection_id ? { connection_id: params.connection_id } : {}) }),
    sourcesRead,
    sourcesRead.then(currentRunsOrUnread),
  ]);
  if(history.mode === "days") { history.data=withCurrentSourceState(history.data,sources).filter(row=>!onlyProblems || syncDayProblem(row)); }
  const {days, ...shownRuns} = loadHistoryRuns(history.mode === "days" ? history.data : [],offset,undefined,onlyProblems);
  if(history.mode === "days") { history.data=days; }
  return { history, sources, now: (current ?? []).filter(row => !params.connection_id || row.connection === params.connection_id), nowUnread: current === null, offset, zone, dateNow, language, ...shownRuns };
}
