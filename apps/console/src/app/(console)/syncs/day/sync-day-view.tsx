// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { joinList } from "@pdpp/display/plain-words";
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
import { resolveHistorySyncCause, retryPendingForRun, savingTriesSpentForRun, startedByHandWords, historyStopHead, stopSentence } from "../../lib/sync-cause.ts";
import { FINISHED_PARTIAL_SYNC, nonRetriedHistoryGap } from "../../lib/source-status-words.ts";
import { COULD_NOT_START_SYNC, runCountPhrase } from "../[runId]/one-sync-model.ts";
function syncEntryResult(row:SyncEntry, language:string): string {
  return row.outcome === "finished" || row.records > 0 ? ` · ${runCountPhrase(row.outcome,row.records,language)}` : "";
}
export function syncDayItems({name,day,offset,zone=offset,language="en-US",rows,demo,fixture,sources=[]}:{name:string;day:string;offset:number;zone?:PersonZone;language?:string;rows:SyncEntry[];demo?:string;fixture?:string;sources?:HistorySource[]}) {
  const labels = { finished: "Finished", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted", could_not_start: "Could not start", syncing: "Syncing now" };
  // The source's current line is about the source, not the row: say it once, on its newest row.
  const nowShown=new Set<string>();
  return rows.map(row => {
    const source=sources.find(candidate=>candidate.id===row.connection_id);
    const now=source?.currentState && !nowShown.has(`${row.connection_id}:${source.currentState}`) ? source.currentState : null;
    if(now) { nowShown.add(`${row.connection_id}:${now}`); }
    const resolved=row.outcome === "failed" || row.outcome === "stopped" || row.outcome === "interrupted" || row.outcome === "could_not_start" ? resolveHistorySyncCause(row.evidence ?? {error:row.cause},source?.serviceName ?? name,{viewerIsRunOwner:source?.viewerIsRunOwner ?? false,credentialKind:source?.credentialKind}) : null;
    // A cause with its own words says whether the sync comes back by itself; it is not always a failure.
    const stop=resolved?.stop;
    const retryByItself=retryPendingForRun(source,row.id,row.trigger,stop);
    // A stop with a past form says only that. The others say, for the source's newest run, whether a retry is armed.
    const cause=stop ? stop.history ? historyStopHead(stop,source?.serviceName ?? name,source?.savingLimitMs) : stopSentence(stop,source?.serviceName ?? name,{copied:null,final:savingTriesSpentForRun(source,row.id,stop),retryByItself,savingLimitMs:source?.savingLimitMs}) : row.outcome === "failed" && resolved ? resolved.sentence : null;
    const classified = row.id && source?.lastRunId === row.id ? source.latestGapClasses : undefined;
    const incomplete = nonRetriedHistoryGap(row.missing, classified);
    const missingNames = (row.missing ?? []).filter(gap => gap.stream && !(classified?.some(other => other.stream === gap.stream && other.kind !== "not_retried")))
      .map(gap => historyKindName(sources, row.connection_id, gap.stream));
    const more=[
      row.outcome === "could_not_start" && !stop ? COULD_NOT_START_SYNC : null,
      now,
      incomplete && missingNames.length ? `Not copied: ${joinList([...new Set(missingNames)], language)}.` : row.outcome !== "finished" && incomplete ? "Some records were not copied." : null,
      row.trigger === "manual" ? startedByHandWords(source?.viewerIsRunOwner) : null,
    ].filter((line): line is string => Boolean(line));
    const label = row.outcome === "finished" && incomplete
      ? FINISHED_PARTIAL_SYNC
      : stop?.label?.(retryByItself) ?? labels[row.outcome];
    return { key: row.history_id, order: row.at + ":" + row.history_id.padStart(20,"0"), content: <Row
      href={row.id ? historyHref(`/sync-history/${encodeURIComponent(row.id)}`,{}, { day, connection_id: row.connection_id, ...(demo ? { demo: "history-sync",fixture } : {}) }) : undefined}
      key={row.history_id}
      label="sync"
      name={`${label}${syncEntryResult(row, language)}`}
      second={cause ? <StateMark tone={stop && !stop.failure ? "none" : "attention"}>{cause}</StateMark> : undefined}
      time={clockLabel(row.at,zone,language)}
    >
      {more.length || source?.currentAnswer?.action ? <div className="rr-g-stack">
        {more.map(line=><p className="rr-g-second" key={line}>{line}</p>)}
        {source?.currentAnswer?.action ? <div><Link className={buttonClass({ tone: "filled" })} href={`/data-sources/${encodeURIComponent(row.connection_id)}`}>{source.currentAnswer.action.label}</Link></div> : null}
      </div> : null}
    </Row> };
  });
}

export function SyncDayRows(props: Parameters<typeof syncDayItems>[0]) {
  return <>{syncDayItems(props).map(item => item.content)}</>;
}
export function SyncDayView({name,day,offset,zone=offset,language,rows,demo,fixture,nextCursor,loadMore,sourceRows,sources=[]}: {name:string;day:string;offset:number;zone?:PersonZone;language:string;rows:SyncEntry[];demo?:string;fixture?:string;moreHref?:string;nextCursor?:string|null;loadMore?:(cursor:string)=>Promise<HistoryPageChunk>;sourceRows?:SyncDay[];sources?:HistorySource[]}) {
  const sourceHref = historySourceDetailHref(sources.find((source) => source.id === rows[0]?.connection_id));
  return <ThingPage mark={rows[0] ? <ConnectorMark connectorId={rows[0].connector_id} name={name} /> : undefined} title={`${name}, ${sentenceDayLabel(day,zone,language)}`} trail={navTrail("/sync-history", {href:sourceHref ?? "/data-sources",label:name})}>
    {sourceRows ? <SyncHistoryDays rows={sourceRows} sources={sources} offset={offset} zone={zone} language={language} demo={fixture} expand /> : <RowGroup><AppendHistory key={`${day}:${name}:${rows[0]?.connection_id ?? ""}`} initial={{items:syncDayItems({name,day,offset,zone,language,rows,demo,fixture,sources}),next:nextCursor ?? null}} load={loadMore} label="Show more" /></RowGroup>}
    {sourceHref ? <RowGroup><Row href={sourceHref} name={`See ${name}`} /></RowGroup> : null}
  </ThingPage>;
}
