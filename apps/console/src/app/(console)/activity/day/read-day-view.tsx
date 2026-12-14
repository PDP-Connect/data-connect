// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { navTrail } from "../../components/navigation-trail.ts";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import type { AppReadEntry } from "../../lib/ref-client.ts";
import type { AppAccess } from "../../apps/app-access.ts";
import { type PersonZone, sentenceDayLabel } from "../../history/day-cut.ts";
import type { HistorySource } from "../../history/source-names.ts";
import { ReadDayPager, type ReadPage } from "./read-day-pager.tsx";
// biome-ignore lint/performance/noBarrelFile: Preserve the existing read-line grouping entry point for callers.
export {groupReadLines} from "./read-day-rows.tsx";
export function ReadDayView({app,day,offset,zone=offset,language,rows,sources,discovery=[],nextCursor,loadMore,pageKey,startsAtBeginning=true}:{startsAtBeginning?:boolean;app:AppAccess;day:string;offset:number;zone?:PersonZone;language:string;rows:AppReadEntry[];sources:HistorySource[];pageKey?:string;discovery?:AppReadEntry[];moreHref?:string;nextCursor?:string|null;loadMore?:(cursor:string)=>Promise<ReadPage>}) {
  return <ThingPage mark={<ConnectorMark connectorId={app.name} name={app.name} />} technical={`/activity/technical?client_id=${encodeURIComponent(app.clientIds[0] ?? "")}`} title={`${app.name}, ${sentenceDayLabel(day,zone,language)}`} trail={navTrail("/activity", { label: `${app.name}, ${sentenceDayLabel(day,zone,language)}` })}>
    {rows.length === 0 && discovery.length === 0 && !nextCursor ? <p>Nothing that day.</p> : null}
    <ReadDayPager key={pageKey ?? `${day}:${app.hrefId}`} rows={rows} discovery={discovery} sources={sources} offset={offset} zone={zone} language={language} nextCursor={nextCursor} loadMore={loadMore} startsAtBeginning={startsAtBeginning} />
    <RowGroup><Row href={`/apps/${encodeURIComponent(app.hrefId)}`} name={`See ${app.name}`} /></RowGroup>
  </ThingPage>;
}
