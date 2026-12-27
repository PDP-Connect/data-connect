// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
/** A count and its noun never split across lines: "1\u00a0time", not "1" / "time". */
const countWordsNoSplit = (...args: Parameters<typeof countWords>) => countWords(...args).replaceAll(" ", "\u00a0");
import { ListPage } from "../components/page-kinds.tsx";
import { EmptyRows, type ListGroupData, type ListRowData, RowGroup, RowGroups } from "../components/row.tsx";
import Link from "next/link";
import { AppendHistory, type HistoryPageChunk } from "../history/append-history.tsx";
import { HistoryFilters } from "../history/history-filters.tsx";
import { RecentSyncsFilterPopover } from "../syncs/history-source-filter.tsx";
import type { AccessChange, AppLook } from "../lib/ref-client.ts";
import type { AppAccess } from "../apps/app-access.ts";
import { appSourceName } from "../apps/app-access.ts";
import { approvalAllowed, approvalRefused } from "@pdpp/display";
import { DEFAULT_LANGUAGE, dayLabel, historyHref, personHistoryTime, visibleDays, type PersonZone } from "../history/day-cut.ts";
import { readSourceName, serviceKey, sourceName, type HistorySource } from "../history/source-names.ts";
import type { NamedAppDay } from "../history/history-apps.ts";
import { newestFirst } from "../lib/newest-read.ts";
import { appFilterOptions } from "./app-filter.ts";
import { connectorRemovalSentence, type ConnectorRemovalDay } from "./connector-removal-activity.ts";

const TIMES = { one: "time", other: "times" };
const RECORDS = { one: "record", other: "records" };

export function appDayHref(row: NamedAppDay, demo?: string, connection?: string): string {
  return historyHref("/activity/day",{}, { app: row.app.hrefId, day: row.day, ...(connection ? {connection_id:connection} : {}), ...(demo ? { demo: demo==="seven-fifty"?"seven-fifty":"history-reads",fixture:demo } : {}) });
}
export function ReadDayLines({
  row,
  sources,
  linked = false,
  language = DEFAULT_LANGUAGE,
  demo,
  sourceLabel = (source) => sourceName(sources, source.connection_id ?? source.source_id, source.source_id),
}: {
  row: NamedAppDay;
  sources: HistorySource[];
  linked?: boolean;
  language?: string;
  demo?: string;
  sourceLabel?: (source: NamedAppDay["sources"][number]) => string;
}) {
  const oneLine = row.sources.length + Number(row.across_sources > 0) === 1;
  const readCount = (reads: number) => oneLine && reads === row.reads ? "" : ` · ${countWordsNoSplit(reads, TIMES, language)}`;
  const ranked = row.sources.map(source => ({
    reads: source.reads,
    href: appDayHref(row, demo, source.connection_id ?? source.source_id),
    text: `${sourceLabel(source)}${readCount(source.reads)}${source.records === null ? "" : ` · ${countWordsNoSplit(source.records, RECORDS, language)}`}`,
  }));
  if (row.across_sources) {
    ranked.push({
      reads: row.across_sources,
      href: appDayHref(row, demo),
      text: `Searched across your data sources${readCount(row.across_sources)}`,
    });
  }
  const lines = ranked.sort((a,b)=>b.reads-a.reads).map(line=>line);
  return <div className="rr-g-text-small mt-1 text-muted-foreground">{lines.slice(0,4).map(line => <p key={line.text}>{linked ? <Link className="text-primary hover:underline" href={line.href}>{line.text}</Link> : line.text}</p>)}{lines.length > 4 ? <p>and {formatCount(lines.length - 4, language)} more</p> : null}</div>;
}
function currentAccessNames(app:AppAccess,sources:HistorySource[]):string[] {
    const currentNames=new Map<string,string>();
    for(const row of app.sourceAccess.filter(candidate=>candidate.in_force)) {
      let ids=row.connection_ids ?? [];
      if(!ids.length) {ids=[row.source.connection_id ?? JSON.stringify(row.source)];}
      for(const id of ids) {currentNames.set(id,sourceName(sources,id,row.source.connector_id ?? row.source.id));}
    }
    return [...currentNames.values()];
 }
/** The client DataConnect's own sync runs as; it is not an app a person allowed. */
const OWN_SYNC_CLIENT_IDS = new Set(["dataconnect-connector-runtime", "dataconnect-console"]);
export function changeSentence(change: AccessChange, app: AppAccess, sources: HistorySource[], language = DEFAULT_LANGUAGE): string {

  const sameService=(left:string,right:string)=>serviceKey(left)===serviceKey(right);
  const storedSources = change.sources ?? (change.source_id ? [{source_id:change.source_id,connection_id:change.connection_id,source_kind:change.source_kind}] : []);
  const rawSources = storedSources;
  const names = [...new Set(rawSources.map(raw => {
    const matched = app.sourceAccess.find(source => sameService(source.source.connector_id ?? source.source.id,raw.source_id) || source.declaredSourceId === raw.source_id || Boolean(raw.connection_id) && source.source.connection_id === raw.connection_id || source.source.connector_id === raw.source_id);
    const name = sourceName(sources,raw.connection_id ?? raw.source_id,matched?.source.connector_id ?? raw.source_id);
    return name === "Data source" && matched ? matched.name || appSourceName(matched.source) || name : name;
  }).filter(name=>name !== "Data source"))];
  const knownSource = names.length ? limitedSourceList(names, 3, language) : null;
  if (OWN_SYNC_CLIENT_IDS.has(change.client_id) || app.clientIds.some((id) => OWN_SYNC_CLIENT_IDS.has(id))) {
    // An own-sync line that cannot name the source says nothing a person can use: "" means do not show it.
    return knownSource ? `DataConnect’s own sync was set up for ${knownSource}` : "";
  }
  if (change.change === "not_allowed") { return approvalRefused(app.name).replace(/\.$/, ""); }
  if (change.change === "removed") { return knownSource ? `You stopped ${app.name} reading ${knownSource}` : `You removed ${app.name}’s access`; }
  if(storedSources.length>1 && app.state === "reading") {
    const current=currentAccessNames(app,sources);
    return `${approvalAllowed(app.name)} Now it can read ${limitedSourceList(current, 3, language)}`;
  }
  return approvalAllowed(app.name, knownSource ?? undefined).replace(/\.$/, "");
}
export function accessChangeHref(app: AppAccess): string | null {
  return app.grantIds.length ? `/apps/${encodeURIComponent(app.hrefId)}` : null;
}
/** Everything the Activity list can show; the page's empty state reads this same list, so the two cannot disagree. */
export function activityItems({rows,changes,looks=[],apps,sources,removals=[],params={}}: {rows:NamedAppDay[];changes:AccessChange[];looks?:AppLook[];apps:AppAccess[];sources:HistorySource[];removals?:ConnectorRemovalDay[];params?:Record<string,string|undefined>}) {
  const byClient = new Map(apps.flatMap(app => app.clientIds.map(id => [id,app] as const)));
  const repeats = new Map<string,AccessChange & {count:number}>();
  for(const change of changes) {
    const app=byClient.get(change.client_id);if(!app) { continue; }
    if(!changeSentence(change,app,sources)) { continue; }
    const key=JSON.stringify([change.day,app.hrefId,changeSentence(change,app,sources)]);
    const prior=repeats.get(key);if(prior) { prior.count++; }else { repeats.set(key,{...change,count:1}); }
  }
  const refusals = rows.filter(row => row.permission_refusals).map(row => ({ day: row.day, at: row.last_refusal_at ?? row.last_at ?? "", key: `refused-${row.app.hrefId}`, refusal: row }));
  if (params.only_failed === "true") return refusals.sort((a,b) => newestFirst(a.at, b.at));
  return [
    ...rows.filter(row => params.only_access !== "true" && row.reads).map(row => ({ day: row.day, at: row.last_at ?? "", key: `read-${row.app.hrefId}`, row })),
    ...refusals,
    ...[...repeats.values()].map(change => ({ day: change.day, at: change.at, key: change.id, change })),
    // An app that asked what it can read read no records, and it is not a change to access: only the plain list shows it.
    ...(params.only_access === "true" ? [] : looks.filter(look => byClient.has(look.client_id)).map(look => ({ day: look.day, at: look.at, key: look.id, look }))),
    ...(params.app || params.connection_id || params.only_access === "true" ? [] : removals)
      .map(removal => ({ day: removal.day, at: removal.at, key: `connector-removal-${removal.id}`, removal })),
  ].sort((a,b) => newestFirst(a.at, b.at));
}
function limitedSourceList(names: readonly string[], limit: number, language: string): string {
  const shown = names.slice(0, limit);
  if (names.length > limit) shown.push(`${formatCount(names.length - limit, language)} more`);
  return joinList(shown, language);
}

/** "Gmail and Steam", "Gmail, Steam, and 2 more": the data sources an app read, most-read first; null when it read none by name. */
export function readSourcesPhrase(row: NamedAppDay, sources: HistorySource[], language = DEFAULT_LANGUAGE): string | null {
  const names = [...new Set(
    [...row.sources].sort((a, b) => b.reads - a.reads).map(source => readSourceName(sources, source.connection_id ?? source.source_id, source.source_id))
  )];
  if (!names.length) { return null; }
  return limitedSourceList(names, 2, language);
}
export function activityDayGroups({rows,changes,looks=[],apps,sources,removals,offset,zone=offset,now=Date.now(),language,params={},demo,days=10_000}: {rows:NamedAppDay[];changes:AccessChange[];looks?:AppLook[];apps:AppAccess[];sources:HistorySource[];removals?:ConnectorRemovalDay[];offset:number;zone?:PersonZone;now?:number;language:string;params?:Record<string,string|undefined>;demo?:string;days?:number}): ListGroupData[] {
  const byClient = new Map(apps.flatMap(app => app.clientIds.map(id => [id,app] as const)));
  const items = activityItems({rows,changes,looks,apps,sources,removals,params});
  const appTitle = (app: AppAccess) => apps.some(other => other !== app && other.name === app.name) ? `${app.name} · ${app.place}` : app.name;
  // The server decides which looks belong to the page (a look is never one of the page's days, and the last page also holds the
  // older ones), so every look it sent is shown and the day limit trims only the other items.
  const isLook = (item: object) => "look" in item;
  const shownDays = new Set(visibleDays(items.filter(item => !isLook(item)), days));
  const listed = items.filter(item => isLook(item) || shownDays.has(item.day));
  return [...new Set(listed.map(item => item.day))].sort().reverse().map(day => ({
    id: day,
    heading: dayLabel(day,zone,language,now),
    rows: listed.filter(item=>item.day===day).map((item): ListRowData => {
      if ("row" in item && item.row) {
        const readSources = readSourcesPhrase(item.row, sources, language);
        return { id: item.key, title: `${appTitle(item.row.app)} ${readSources ? `read ${readSources}` : "searched across your data sources"} · ${countWordsNoSplit(item.row.reads, TIMES, language)}`, href: appDayHref(item.row,demo,params.connection_id), time: personHistoryTime(item.row.last_at,zone,language,now) };
      }
      if ("refusal" in item && item.refusal) {
        return { id: item.key, title: `${appTitle(item.refusal.app)} asked for something it may not read`, second: `Refused ${countWordsNoSplit(item.refusal.permission_refusals, TIMES, language)}`, href: appDayHref(item.refusal,demo,params.connection_id), time: personHistoryTime(item.at,zone,language,now) };
      }
      if ("removal" in item && item.removal) {
        return { id: item.key, title: connectorRemovalSentence(item.removal).replace(/\.$/, ""), time: personHistoryTime(item.at,zone,language,now) };
      }
      if ("look" in item && item.look) {
        const app = byClient.get(item.look.client_id) as AppAccess;
        return { id: item.key, title: `${appTitle(app)} looked at the list of what it can read`, href: accessChangeHref(app) ?? undefined, time: personHistoryTime(item.at,zone,language,now) };
      }
      const change = (item as {change: AccessChange & {count:number}}).change;
      const app = byClient.get(change.client_id) as AppAccess;
      const repeated = change.count > 1;
      return { id: item.key, title: `${changeSentence(change,app,sources,language)}${repeated ? ` · ${countWordsNoSplit(change.count, TIMES, language)}` : ""}`, href: accessChangeHref(app) ?? undefined, time: personHistoryTime(item.at,zone,language,now) };
    }),
  }));
}
export function activityHistoryItems(props: Parameters<typeof activityDayGroups>[0]) {
  const items = activityItems(props);
  return activityDayGroups(props).map(group => ({
    key: group.id, order: group.id,
    content: { group, orders: Object.fromEntries(items.filter(item => item.day === group.id).map(item => [item.key,item.at])) },
  }));
}
export const removalsNotice = <p className="rr-g-second" role="status">Some data source removals aren’t shown because the list reached its limit.</p>;
export function ActivityDays({ removalsTruncated = false, ...props }: Parameters<typeof activityDayGroups>[0] & { removalsTruncated?: boolean | undefined }) {
  return <>
    {removalsTruncated ? removalsNotice : null}
    <RowGroups groups={activityDayGroups(props)} />
  </>;
}
export { appFilterOptions } from "./app-filter.ts";
export function ActivityView({ rows, changes, looks = [], apps, sources, removals, removalsTruncated, offset, zone=offset, now, language, days = 7, params = {}, demo, firstDay, beforeDay, loadMore, signInHelp }: {
  /** Admin help links the reader made or that were for them (settings/sign-in-help). */
  signInHelp?: ReactNode;
  firstDay?:string|null;beforeDay?:string|null;loadMore?:(cursor:string)=>Promise<HistoryPageChunk>;
  rows: NamedAppDay[]; changes: AccessChange[]; looks?: AppLook[]; apps: AppAccess[]; sources: HistorySource[]; removals?: ConnectorRemovalDay[]; removalsTruncated?: boolean | undefined; offset: number; zone?: PersonZone; now?: number; language: string; days?: number; params?: Record<string,string | undefined>; demo?: string;
}) {
  const hasItems=activityItems({rows,changes,looks,apps,sources,removals,params}).length>0;
  /** Earlier days or an app that has read: the page may be quiet today without the account being quiet. */
  const hasHistory=hasItems || Boolean(beforeDay) || apps.some(app=>Boolean(app.lastRead) || Boolean(app.lastLooked));
  const hasConnectedApp = apps.some((app) =>
    app.state === "reading" && app.clientIds.some((id) => !OWN_SYNC_CLIENT_IDS.has(id)));
  return <ListPage intro="What apps read, and when. DataConnect records what an app read, not what it asked for." title="Activity">
    {signInHelp}
    {hasHistory ? <HistoryFilters path="/activity">{demo ? <input type="hidden" name="demo" value={demo} /> : null}<input name="app" type="hidden" value={params.app ?? ""} /><input name="connection_id" type="hidden" value={params.connection_id ?? ""} /><RecentSyncsFilterPopover path="/activity" currentValue={params.app ?? ""} label="App" name="app" options={appFilterOptions(apps)} params={params} /><RecentSyncsFilterPopover path="/activity" currentValue={params.connection_id ?? ""} label="Data source" name="connection_id" options={[{value:"",label:"All data sources"},...sources.map(source => ({value:source.id,label:source.name}))]} params={params} /><label className="rr-g-filter"><input name="only_access" type="checkbox" value="true" defaultChecked={params.only_access === "true"} />Only changes to access</label><label className="rr-g-filter"><input name="only_failed" type="checkbox" value="true" defaultChecked={params.only_failed === "true"} />Only failed activity</label></HistoryFilters> : null}
    {!hasItems && (params.app || params.connection_id || params.only_access || params.only_failed) ? <RowGroup><EmptyRows add={{ href: "/activity", label: "Show everything" }} note="Nothing matches." /></RowGroup> : null}
    {hasItems || params.app || params.connection_id || params.only_access || params.only_failed ? null : hasHistory ? (
      <RowGroup><EmptyRows note="No activity today." /></RowGroup>
    ) : (
      <RowGroup>
        <EmptyRows
          add={hasConnectedApp ? undefined : { href: "/connect-an-app", label: "Connect an app" }}
          note="No app has read your data yet. When an app reads, it shows here."
        />
      </RowGroup>
    )}
    <AppendHistory key={JSON.stringify(params)} initial={{items:activityHistoryItems({rows,changes,looks,apps,sources,removals,offset,zone,now,language,params,demo,days}),notice:removalsTruncated ? removalsNotice : null,next:beforeDay ?? null,firstDay}} load={loadMore} label="Earlier" />
  </ListPage>;
}
