// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { navTrail } from "../../components/navigation-trail.ts";
import { buttonClass } from "../../components/button.tsx";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import Link from "next/link";
import { AppendHistory, type HistoryPageChunk } from "../../history/append-history.tsx";
import { SyncHistoryDays } from "../daily-syncs-view.tsx";
import { historyKindName, historySourceDetailHref, type HistorySource } from "../../history/source-names.ts";
import type { SyncDay, SyncEntry } from "../../lib/ref-client.ts";
import { type PersonZone, clockLabel, sentenceDayLabel, historyHref } from "../../history/day-cut.ts";
import { resolveSyncCause, retryPendingForRun, savingTriesSpentForRun, startedByHandWords, stopSentence } from "../../lib/sync-cause.ts";
import { runStatusWithGaps } from "../../lib/run-gaps.ts";
import { COULD_NOT_START_SYNC, runCountPhrase } from "../[runId]/one-sync-model.ts";
function syncEntryResult(row:SyncEntry): string {
  return row.outcome === "finished" || row.records > 0 ? ` · ${runCountPhrase(row.outcome,row.records)}` : "";
}
function syncMissingSentence(row:SyncEntry,sources:HistorySource[]): string {
  return row.missing?.some(gap=>gap.stream) ? `Didn’t come: ${row.missing.filter(gap=>gap.stream).map(gap=>historyKindName(sources,row.connection_id,gap.stream)).join(", ")}.` : "Some records didn’t come.";
}
export function SyncDayRows({name,day,offset,zone=offset,rows,demo,fixture,sources=[]}:{name:string;day:string;offset:number;zone?:PersonZone;rows:SyncEntry[];demo?:string;fixture?:string;sources?:HistorySource[]}) {
  const labels = { finished: "Finished", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted", could_not_start: "Could not start", syncing: "Syncing now" };
  // The source's current line is about the source, not the row: say it once, on its newest row.
  const nowShown=new Set<string>();
  return <>{rows.map(row => {
    const source=sources.find(candidate=>candidate.id===row.connection_id);
    const now=source?.currentState && !nowShown.has(`${row.connection_id}:${source.currentState}`) ? source.currentState : null;
    if(now) { nowShown.add(`${row.connection_id}:${now}`); }
    const resolved=row.outcome === "failed" || row.outcome === "stopped" || row.outcome === "interrupted" || row.outcome === "could_not_start" ? resolveSyncCause(row.evidence ?? {error:row.cause},source?.serviceName ?? name,{viewerIsRunOwner:source?.viewerIsRunOwner ?? false}) : null;
    // A cause with its own words says whether the sync comes back by itself; it is not always a failure.
    const stop=resolved?.stop;
    const retryByItself=retryPendingForRun(source,row.id,row.trigger,stop);
    const cause=stop ? stopSentence(stop,source?.serviceName ?? name,{copied:null,final:savingTriesSpentForRun(source,row.id,stop),retryByItself,savingLimitMs:source?.savingLimitMs}) : row.outcome === "failed" && resolved ? resolved.sentence : null;
    const more=[
      row.outcome === "could_not_start" && !stop ? COULD_NOT_START_SYNC : null,
      now,
      row.missing?.length ? syncMissingSentence(row,sources) : null,
      row.trigger === "manual" ? startedByHandWords(source?.viewerIsRunOwner) : null,
    ].filter((line): line is string => Boolean(line));
    const label = runStatusWithGaps(row.outcome, Boolean(row.missing?.length)) === "succeeded_with_gaps"
      ? "Finished with gaps"
      : stop?.label?.(retryByItself) ?? labels[row.outcome];
    return <Row
      href={row.id ? historyHref(`/sync-history/${encodeURIComponent(row.id)}`,{}, { day, connection_id: row.connection_id, ...(demo ? { demo: "history-sync",fixture } : {}) }) : undefined}
      key={row.history_id}
      label="sync"
      name={`${label}${syncEntryResult(row)}`}
      second={cause ? <StateMark tone={stop && !stop.failure ? "none" : "attention"}>{cause}</StateMark> : undefined}
      time={clockLabel(row.at,zone)}
    >
      {more.length || source?.currentAnswer?.action ? <div className="rr-g-stack">
        {more.map(line=><p className="rr-g-second" key={line}>{line}</p>)}
        {source?.currentAnswer?.action ? <div><Link className={buttonClass({ tone: "filled" })} href={`/data-sources/${encodeURIComponent(row.connection_id)}`}>{source.currentAnswer.action.label}</Link></div> : null}
      </div> : null}
    </Row>;
  })}</>;
}

export function SyncDayView({name,day,offset,zone=offset,language,rows,demo,fixture,nextCursor,loadMore,sourceRows,sources=[]}: {name:string;day:string;offset:number;zone?:PersonZone;language:string;rows:SyncEntry[];demo?:string;fixture?:string;moreHref?:string;nextCursor?:string|null;loadMore?:(cursor:string)=>Promise<HistoryPageChunk>;sourceRows?:SyncDay[];sources?:HistorySource[]}) {
  const sourceHref = historySourceDetailHref(sources.find((source) => source.id === rows[0]?.connection_id));
  return <ThingPage mark={rows[0] ? <ConnectorMark connectorId={rows[0].connector_id} name={name} /> : undefined} title={`${name}, ${sentenceDayLabel(day,zone,language)}`} trail={navTrail("/sync-history", {href:sourceHref ?? "/data-sources",label:name})}>
    {sourceRows ? <SyncHistoryDays rows={sourceRows} sources={sources} offset={offset} zone={zone} language={language} demo={fixture} expand /> : <RowGroup><AppendHistory key={`${day}:${name}:${rows[0]?.connection_id ?? ""}`} initial={{content:<SyncDayRows name={name} day={day} offset={offset} zone={zone} rows={rows} demo={demo} fixture={fixture} sources={sources} />,next:nextCursor ?? null}} load={loadMore} label="Show more" /></RowGroup>}
    {sourceHref ? <RowGroup><Row href={sourceHref} name={`See ${name}`} /></RowGroup> : null}
  </ThingPage>;
}
