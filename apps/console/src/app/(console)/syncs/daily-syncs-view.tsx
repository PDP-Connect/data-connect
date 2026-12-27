// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { SourceName } from "../../../components/source-name.tsx";
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { RecentSyncsFilterPopover } from "./history-source-filter.tsx";
import { HistoryDateFilter } from "./history-date-filter.tsx";
import { historyActionLabel, historyRunDayItems } from "./history-runs.tsx";
import type { SyncEntry } from "../lib/ref-client.ts";
import { buttonClass } from "../components/button.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { EmptyRows, Row, RowGroup } from "../components/row.tsx";
import { StateMark } from "../components/state-mark.tsx";
import Link from "next/link";
import { resolveSyncCause, retryPendingForRun, startedByHandWords } from "../lib/sync-cause.ts";
import { AppendHistory, type HistoryPageChunk } from "../history/append-history.tsx";
import { HistoryFilters } from "../history/history-filters.tsx";
import type { CurrentSyncDay } from "./current-source-state.ts";
import type { SyncDay } from "../lib/ref-client.ts";
import { runCountPhrase } from "./[runId]/one-sync-model.ts";
import { pastSyncWords } from "./sync-history-words.ts";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { relativeTime } from "@pdpp/display/relative-time";
import { type PersonZone, dayLabel, historyHref, historyRange, personHistoryTime, visibleDays } from "../history/day-cut.ts";
import { historyKindName, sourceName, type HistorySource } from "../history/source-names.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export function syncCause(cause: string | null, name: string): string | null {
  const result = resolveSyncCause({reason:cause},name);
  return result.known ? result.sentence : null;
}
export function syncDaySentence(row: CurrentSyncDay, name: string, missingNames: string[] = [], retryPending = false, viewerIsRunOwner = false, savingLimitMs: number | null = null, language = "en-US", credentialKind: string | null = null): string {
  const currentPart = row.currentState ? ` · ${row.currentState}` : "";
  const knownMissing=[...new Set(missingNames.filter(candidate=>candidate!=="records"))];
  const missing = row.missing?.length ? ` · ${knownMissing.length ? joinList(knownMissing, language) : "Some records"} not copied` : "";
  if (!row.ran) { return `Not checked · could not start ${countWords(row.could_not_start, { one: "time", other: "times" }, language)}${currentPart}`; }
  const resolved = row.last_outcome === "failed" || row.last_outcome === "stopped" || row.last_outcome === "interrupted" ? resolveSyncCause(row.evidence ?? {error:row.cause},name,{viewerIsRunOwner,credentialKind}) : null;
  if (resolved?.stop) {
    // The current line would repeat the stop's own words, so only another kind of current state is added.
    const repeatsStop = row.currentState !== undefined && [true, false].some(byItself => row.currentState!.replace(/^Now: /,"").startsWith(resolved.stop!.head(name, byItself, savingLimitMs)));
    const otherCurrent = row.currentState && !repeatsStop ? currentPart : "";
    return `${pastSyncWords(resolved.stop.list(retryPending))}${row.could_not_start ? ` · ${formatCount(row.could_not_start, language)} could not start` : ""}${missing}${otherCurrent}`;
  }
  if (row.last_outcome === "failed" && resolved) {
    const cause = resolved.sentence;
    // "Now" must not repeat the cause.
    // When "Now" starts with the same words as the cause, the line says them once.
    const now = row.currentState?.replace(/^Now: /,"") ?? "";
    const causeWords = cause.replace(/\.$/, "");
    const nowWords = now.replace(/\.$/, "");
    const repeats = nowWords === causeWords || nowWords.startsWith(`${causeWords}.`);
    const failure = repeats ? nowWords : causeWords;
    const currentAfterFailure = row.currentState && (repeats || (resolved.needsPerson && now.startsWith("Waiting on a fix from the DataConnect maintainers"))) ? "" : currentPart;
    let failureTimes = "";
    if (row.failed > 1) failureTimes = ` ${countWords(row.failed, { one: "time", other: "times" }, language)}`;
    return `Failed${failureTimes}: ${pastSyncWords(failure)}${row.could_not_start ? ` · ${formatCount(row.could_not_start, language)} could not start` : ""}${missing}${currentAfterFailure}`;
  }
  let checked: string;
  if (row.ran === 1 && row.manual === 1) {
    checked = startedByHandWords(viewerIsRunOwner);
  } else if (row.ran === 1) {
    checked = "Checked once";
  } else {
    checked = `Checked ${countWords(row.ran, { one: "time", other: "times" }, language)}`;
  }
  const incomplete = row.failed+row.stopped+row.interrupted;
  // The total includes cut-off runs, so it is a floor; with no count reported there is nothing true to say.
  const count = row.interrupted > 0 && row.records === 0 ? "" : ` · ${runCountPhrase(row.interrupted > 0 ? "interrupted" : "finished", row.records, language)}`;
  return `${checked}${count}${incomplete ? ` · ${formatCount(incomplete, language)} did not finish` : ""}${row.could_not_start ? ` · ${formatCount(row.could_not_start, language)} could not start` : ""}${missing}${currentPart}`;
}
/** The current step button belongs under the newest sync of a source, and only when that sync failed. */
export function currentActionShown(row: CurrentSyncDay): boolean {
  return row.last_outcome === "failed" && row.currentState !== undefined;
}
/** A past failure stays a problem even when the source is healthy now; a current problem adds to it. */
export function syncDayProblem(row: CurrentSyncDay): boolean {
  return row.currentProblem === true || row.failed + row.stopped + row.interrupted > 0 || Boolean(row.missing?.length) || row.could_not_start > 0;
}
export { historyActionLabel };
export function SyncHistoryDays({rows,sources,offset,zone=offset,language,now=new Date().getTime(),demo,onlyProblems=false,expand=false}: {rows:CurrentSyncDay[];sources:HistorySource[];offset:number;zone?:PersonZone;language:string;now?:number;demo?:string;onlyProblems?:boolean;expand?:boolean}) {
  const name=(row:SyncDay)=>sourceName(sources,row.connection_id,row.connector_id);
  const sourceIds=new Set(rows.map(row=>row.connection_id));
  const onlySource=sourceIds.size===1 ? [...sourceIds][0] : undefined;
  const today = historyRange(offset, now, zone).last;
  return <>{visibleDays(rows,10_000).map(day=>{
    const all=rows.filter(row=>row.day===day);
    const older=!expand && day!==today;
    const fine=older ? all.filter(row=>!syncDayProblem(row)) : [];
    const shown=older ? all.filter(syncDayProblem) : all;
    const collapsed=fine.length>0 && !onlyProblems;
    // A day with healthy sources folded away: its heading is the link that opens them, so the day is said once.
    const dayHref=historyHref("/sync-history/day",{}, {day,connection_id:onlySource,...(demo?{demo:"all-sources",fixture:demo}:{})});
    return <RowGroup key={day} label={collapsed ? <Link className="text-primary hover:underline" href={dayHref}>{dayLabel(day,zone,language,now)} <span aria-hidden="true">›</span></Link> : dayLabel(day,zone,language,now)}>
      {collapsed ? <p className="rr-g-second">{countWords(fine.length, { one: "data source", other: "data sources" }, language)} checked, no problems</p> : null}
      {shown.map(row=>{
        const source=sources.find(candidate=>candidate.id===row.connection_id);
        const sentence=syncDaySentence(row,source?.serviceName ?? name(row),row.missing?.map(item=>historyKindName(sources,row.connection_id,item.stream)),retryPendingForRun(source,row.last_run_id,row.last_trigger,row.last_outcome==="failed" ? resolveSyncCause(row.evidence ?? {error:row.cause},source?.serviceName ?? name(row),{viewerIsRunOwner:source?.viewerIsRunOwner ?? false}).stop : undefined),source?.viewerIsRunOwner ?? false,source?.savingLimitMs ?? null, language, source?.credentialKind);
        const action=currentActionShown(row) && source?.currentAnswer?.action ? <Link className={buttonClass({ tone: "outlined" })} href={`/data-sources/${encodeURIComponent(row.connection_id)}`}>{historyActionLabel(source?.currentAnswer?.action?.label ?? "", source?.serviceName ?? name(row))}</Link> : null;
        return <Row
          href={historyHref("/sync-history/day",{}, {connection_id:row.connection_id,day,...(demo?{demo:"history-day",fixture:demo}:{})})}
          key={row.connection_id}
          label="sync-day"
          mark={<ConnectorMark connectorId={row.connector_id} name={name(row)} />}
          name={<SourceName value={name(row)} />}
          second={source?.currentAnswer?.needsYou && row.last_outcome === "failed" ? <StateMark tone="attention">{sentence}</StateMark> : sentence}
          time={personHistoryTime(row.last_at, zone, language, now)}
        >
          {action ? <div>{action}</div> : null}
        </Row>;
      })}
    </RowGroup>;
  })}</>;
}
export function DailySyncsView({ runs = [], moreRuns = [], rows, sources, current = [], nowUnread = false, offset, zone = offset, now = new Date().getTime(), language, days = 7, params = {}, demo, firstDay, beforeDay, loadMore }: {
  runs?: SyncEntry[]; moreRuns?: {day:string;connection_id:string}[]; rows: SyncDay[]; sources: HistorySource[]; current?: { id: string; name: string; needs: boolean; at: string; connectorId?: string }[];
  /** True when the running syncs could not be read; the history still shows. */
  nowUnread?: boolean;
  firstDay?: string | null; beforeDay?: string | null; loadMore?: (cursor:string)=>Promise<HistoryPageChunk>;
  offset: number; zone?: PersonZone; now?: number; language: string; days?: number; params?: Record<string,string | undefined>; demo?: string;
}) {
  const shown = visibleDays(rows,days);
  // A running sync is listed once, under "Now": the day's list leaves out the runs that group already shows.
  const runningNow = new Set(current.map(row => row.id));
  const finishedOrStopped = runs.filter(run => !(run.id && runningNow.has(run.id)));
  const historyProps = { rows: finishedOrStopped, more: moreRuns, sources, offset, zone, now, language, demo };
  return <ListPage title="Sync history">
    {sources.length ? <HistoryFilters path="/sync-history">
      {demo ? <input name="demo" type="hidden" value={demo} /> : null}
      <input name="connection_id" type="hidden" value={params.connection_id ?? ""} />
      <RecentSyncsFilterPopover path="/sync-history" currentValue={params.connection_id ?? ""} label="Data source" name="connection_id" options={[{value:"",label:"All data sources"},...sources.map(source=>({value:source.id,label:source.name}))]} params={params} />
      <label className="rr-g-filter"><input defaultChecked={params.only_problems === "true"} name="only_problems" type="checkbox" value="true" />Only problems</label><HistoryDateFilter date={params.date} />
    </HistoryFilters> : null}
    {current.length ? <RowGroup label="Now">{current.map(row => <Row action={row.needs ? <Link className={buttonClass({ tone: "outlined" })} href={`/sync-history/${encodeURIComponent(row.id)}/stream`}>Continue</Link> : undefined} href={row.needs ? undefined : `/sync-history/${encodeURIComponent(row.id)}${demo ? "?demo=syncing" : ""}`} key={row.id} label="now" mark={row.connectorId ? <ConnectorMark connectorId={row.connectorId} name={row.name} /> : undefined} name={row.needs ? <Link href={`/sync-history/${encodeURIComponent(row.id)}${demo ? "?demo=needs-you" : ""}`}>{row.name}</Link> : row.name} second={row.needs ? <StateMark tone="attention">{NEEDS_YOU} to finish signing in</StateMark> : <StateMark tone="accent">{`Syncing now · started ${relativeTime(row.at, { now, zone, language })}`}</StateMark>} />)}</RowGroup> : nowUnread ? <RowGroup label="Now"><p className="rr-g-empty">Couldn’t check for running syncs. <TryAgain /></p></RowGroup> : null}
    <AppendHistory key={JSON.stringify(params)} initial={{dayItems:historyRunDayItems(historyProps),next:beforeDay ?? null,firstDay:shown.length ? firstDay : null}} load={loadMore} label="Earlier" />
    {(shown.length || current.length || nowUnread) ? null : params.connection_id || params.only_problems || demo === "no-match" ? <RowGroup><EmptyRows add={{ href: "/sync-history", label: "Show everything" }} note="Nothing matches." /></RowGroup> : <RowGroup><EmptyRows add={{ href: "/data-sources/add", label: "Add a data source" }} note="Nothing has synced yet. When you add a data source, each sync shows here." /></RowGroup>}
  </ListPage>;
}
