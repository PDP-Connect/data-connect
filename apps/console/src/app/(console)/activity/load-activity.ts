// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isInternalOwnerClient } from "pdpp-reference-implementation/reference-local-defaults";
import { listAppHistory, listAppAccess } from "../lib/ref-client.ts";
import { groupGrantAccessByApp } from "../apps/app-access.ts";
import { readPersonDateSettings, readPersonOffset } from "../history/server-day.ts";
import { historyRange } from "../history/day-cut.ts";
import { activityPageDays } from "./activity-page-days.ts";
import { activityClientIds } from "./app-filter.ts";
import { loadHistorySources } from "../history/load-sources.ts";
import { historyPracticeSources, practiceEnabled } from "../history/practice.ts";
import { practiceAppHistory } from "../history/history-apps.ts";
import { connectorRemovalBefore, connectorRemovalPage } from "./connector-removal-activity.ts";
import { loadConnectorRemovalActivity } from "./load-connector-removal-activity.ts";
export async function loadActivity(params: Record<string,string | undefined>) {
  const [offset, {language, zone}] = await Promise.all([readPersonOffset(), readPersonDateSettings()]);
  const now = Date.now();
  if (practiceEnabled(params.demo)) {
    const {history,apps} = practiceAppHistory(params.demo as string,offset);
    if (history.mode === "days") {
      if (params.app) {
        const selected = activityClientIds(apps, params.app);
        history.data = history.data.filter(row => selected.has(row.client_id));
        history.changes = history.changes.filter(row => selected.has(row.client_id));
        history.looks = history.looks.filter(row => selected.has(row.client_id));
      }
      if (params.connection_id) {
        history.data = history.data.map(row=>{ const sources = row.sources.filter(source=>source.connection_id===params.connection_id); return {...row,sources,reads:sources.reduce((n,s)=>n+s.reads,0),across_sources:0}; }).filter(row=>row.reads);
        history.changes = history.changes.filter(row=>row.connection_id===params.connection_id);
        history.looks = [];
      }
    }
    return { history, apps, sources: historyPracticeSources(), removals: [], removalsTruncated: false, offset, language, zone: offset, now };
  }
  const range = historyRange(offset, now, zone);
  const last = params.date ?? range.last;
  const days = activityPageDays(params);
  const removalBefore = params.app || params.connection_id || params.only_access === "true" || params.only_failed === "true"
    ? null : connectorRemovalBefore(last, params.before, zone);
  const [registrations,sources,history,definitionRemovals] = await Promise.all([
    listAppAccess(),loadHistorySources(),
    listAppHistory({ ...range,as_of:new Date(now).toISOString(),days,...(params.before?{before:params.before}:{}),...(params.date?{last:params.date}:{}), ...(params.connection_id ? { connection_id: params.connection_id } : {}) }),
    removalBefore ? loadConnectorRemovalActivity(removalBefore) : { removals: [], truncated: false },
  ]);
  const page = history.mode === "days" ? connectorRemovalPage({
    removals: definitionRemovals.removals, truncated: definitionRemovals.truncated,
    appDays: [...history.data.map(row => row.day), ...history.changes.map(row => row.day)],
    appBefore: history.before_day, appFirst: history.first_day, before: params.before, last, zone, days,
  }) : null;
  if (page && history.mode === "days") {
    history.data = history.data.filter(row => row.day >= page.cutoff);
    history.changes = history.changes.filter(row => row.day >= page.cutoff);
    // The server chose these looks for this page. Only when the next page (before the cutoff) will list the older ones are they left
    // for it; on the last page every look stays.
    if (page.beforeDay !== null) history.looks = history.looks.filter(row => row.day >= page.cutoff);
    history.before_day = page.beforeDay;
    history.first_day = page.firstDay;
    history.has_more = page.beforeDay !== null;
  }
  const known = new Set(registrations.data.map(row=>row.client_id));
  const apps = groupGrantAccessByApp((history.mode === "days" ? [...registrations.data,...history.identities.filter(row=>!known.has(row.client_id))] : registrations.data).filter(row=>!isInternalOwnerClient(row.client_id)));
  if (history.mode === "days" && params.app) {
    const selected = activityClientIds(apps, params.app);
    history.data = history.data.filter(row => selected.has(row.client_id));
    history.changes = history.changes.filter(row => selected.has(row.client_id));
    history.looks = history.looks.filter(row => selected.has(row.client_id));
  }
  return { history, apps, sources, removals: page?.removals ?? [], removalsTruncated: definitionRemovals.truncated, offset, language, zone, now };
}
