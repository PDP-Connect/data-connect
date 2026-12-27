"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {useState} from "react";
import type {AppReadEntry} from "../../lib/ref-client.ts";
import type {PersonZone} from "../../history/day-cut.ts";
import type {HistorySource} from "../../history/source-names.ts";
import {ReadDayRows} from "./read-day-rows.tsx";
import { mergeHistory, type HistoryItem } from "../../history/merge-history.ts";
import { Button } from "../../components/button.tsx";
export interface ReadPage {rows:AppReadEntry[];next:string|null}
/** Keep the raw page join until grouping, so identical boundary reads become one line. */
export function ReadDayPager({rows,discovery,sources,offset,zone=offset,language,nextCursor,loadMore,startsAtBeginning=true}:{startsAtBeginning?:boolean;rows:AppReadEntry[];discovery:AppReadEntry[];sources:HistorySource[];offset:number;zone?:PersonZone;language?:string;nextCursor?:string|null;loadMore?:(cursor:string)=>Promise<ReadPage>}) {
  const keyed = (rows: AppReadEntry[]) => rows.map(row => ({ key: row.id, order: row.at + ":" + row.id, content: row }));
  const [extra,setExtra]=useState<AppReadEntry[]>([]);
  const [loadedNext,setLoadedNext]=useState<string|null>(null);
  const [loaded,setLoaded]=useState(false);
  const [busy,setBusy]=useState(false);const [error,setError]=useState(false);
  const [previousRows,setPreviousRows]=useState(rows);
  const [bridged,setBridged]=useState<HistoryItem<AppReadEntry>[]>([]);
  const merged=mergeHistory(keyed(rows),keyed(extra),bridged,keyed(previousRows),loaded || busy);
  if (rows !== previousRows) {
    setPreviousRows(rows);
    setBridged(merged.bridged);
  }
  const next=loaded ? loadedNext : nextCursor ?? null;
  async function append() {
    if(!(next && loadMore ) || busy) { return; }
    setBusy(true);setError(false);
    try {const page=await loadMore(next);setExtra(previous=>[...previous,...page.rows]);setLoadedNext(page.next);setLoaded(true);} catch {setError(true);} finally {setBusy(false);}
  }
  return <><ReadDayRows rows={merged.items.map(item=>item.content)} sources={sources} offset={offset} zone={zone} language={language} complete={!next && startsAtBeginning} />
    {next ? <p className="rr-g-text-small text-muted-foreground">Totals appear after all of this day’s reads have loaded.</p> : null}
    {discovery.length ? <><ReadDayRows rows={discovery} sources={sources} offset={offset} zone={zone} language={language} /><p className="rr-g-text-small text-muted-foreground">Asking what it may read is not reading your data.</p></> : null}
    {error ? <p>Couldn’t load more activity.</p> : null}
    {next && loadMore ? <Button tone="filled" disabled={busy} onClick={append} type="button">{busy?"Loading…":error?"Try again":"Show more"}</Button> : null}
  </>;
}
