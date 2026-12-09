// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { loadActivity } from "../load-activity.ts";
import { listAppHistory } from "../../lib/ref-client.ts";
import { readPersonDateSettings, readPersonOffset } from "../../history/server-day.ts";
import { historyHref, historyQueryZone, personDay } from "../../history/day-cut.ts";
import { practiceNow,historyPracticeSources, practiceEnabled, readPractice } from "../../history/practice.ts";
import { practiceHistoryApps } from "../../history/history-apps.ts";
export async function loadReadDay(params: Record<string,string | undefined>) {
  const practice = practiceEnabled(params.demo); const [offset, {language, zone: viewerZone}] = await Promise.all([readPersonOffset(), readPersonDateSettings()]);
  const zone = practice ? offset : viewerZone;
  const queryZone = historyQueryZone(offset, zone);
  const { apps,sources } = practice ? { apps: practiceHistoryApps(params.fixture ?? "mixed"),sources: historyPracticeSources() } : await loadActivity({date:params.day});
  const app = apps.find(app=>app.hrefId===params.app) ?? (practice?apps[0]:undefined);
  const day = params.day ?? (practice ? personDay(Date.now(),offset) : "");
  if (!app || !day) return null;
  const history = practice ? readPractice(params.demo as string,practiceNow(day,offset),offset) : await listAppHistory({ first: day, last: day, day, ...queryZone, client_ids: app.clientIds, ...(params.connection_id ? {connection_id:params.connection_id} : {}), limit: params.more === "1" ? 100 : 50, ...(params.cursor ? { cursor: params.cursor } : {}) });
  if (history.mode !== "reads") return null;
  if(practice && params.connection_id)history.data=history.data.filter(row=>row.connection_id===params.connection_id);
  const discoveryShapes=["schema","stream_list","connector_list","stream_metadata"];
  const dataRows=practice ? history.data.filter(row=>!discoveryShapes.includes(row.shape ?? "") || row.refused) : history.data;
  const discovery=history.discovery ?? history.data.filter(row=>discoveryShapes.includes(row.shape ?? "") && !row.refused);
  const start=practice ? Number(params.cursor ?? 0) : 0;
  const rows = practice ? dataRows.slice(start,start+50) : dataRows;
  const more = history.has_more || start+rows.length < dataRows.length;
  return { startsAtBeginning:!params.cursor,pageKey:JSON.stringify([app.hrefId,day,params.connection_id ?? ""]),app,day,offset,zone,language,rows,sources,discovery,nextCursor:more ? history.next_cursor ?? String(start+rows.length) : null,moreHref:more ? historyHref("/activity/day",params,history.next_cursor ? {cursor:history.next_cursor} : {more:"1"}) : undefined };
}
