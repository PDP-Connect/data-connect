// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useState, type ReactNode } from "react";
import { Button } from "../components/button.tsx";
import { personDay, personDayHeading } from "./day-cut.ts";
import { usePersonDate } from "./person-date-context.tsx";
export interface HistoryDayItem { day: string; content: ReactNode }
/** A page of history: one block (`content`), or cut into days (`dayItems`) so that a day can move between pages. */
export type HistoryPageChunk = { next: string | null; firstDay?: string | null } & (
  | { content: ReactNode; dayItems?: undefined }
  | { content?: undefined; dayItems: HistoryDayItem[] }
);
const chunkContent = (chunk: HistoryPageChunk) =>
  chunk.dayItems ? chunk.dayItems.map(item => <div key={item.day}>{item.content}</div>) : chunk.content;
export function historyStartLabel(day: string, language: string, now = Date.now()): string {
  // The day headings above this line write days one way; so does this sentence.
  return `History starts ${personDayHeading(day,language,personDay(now,0).slice(0,4))}.`;
}
export function AppendHistory({ initial, load, label }: { initial: HistoryPageChunk; load?: (cursor: string)=>Promise<HistoryPageChunk>; label: "Earlier" | "Show more" }) {
  const [pages,setPages]=useState<(HistoryPageChunk & {key:string})[]>([]);
  const [busy,setBusy]=useState(false);const [error,setError]=useState(false);
  const [previousInitial, setPreviousInitial] = useState(initial);
  const [bridgedDays, setBridgedDays] = useState<HistoryDayItem[]>([]);
  if (initial !== previousInitial) {
    setPreviousInitial(initial);
    if ((pages.length || busy) && initial.dayItems && previousInitial.dayItems && initial.next && previousInitial.next && initial.next > previousInitial.next) {
      // The cursor is the last included day. The new head no longer owns
      // the older part of the previous head, but the appended page starts
      // strictly before the old cursor. Keep those displaced, already-read days.
      const shifted = previousInitial.dayItems.filter(item => item.day < initial.next! && item.day >= previousInitial.next!);
      setBridgedDays(previous => [...new Map([...previous, ...shifted].map(item => [item.day, item])).values()]);
    }
  }
  const last=pages[pages.length-1] ?? initial;
  const dayItems = initial.dayItems && pages.every(page => page.dayItems)
    ? [...new Map([...pages.flatMap(page => page.dayItems ?? []), ...bridgedDays, ...initial.dayItems].map(item => [item.day, item])).values()].sort((a,b) => b.day.localeCompare(a.day))
    : null;
  async function append() {
    if (!last?.next || !load || busy) return;
    setBusy(true);setError(false);
    try { const page=await load(last.next); setPages(previous=>[...previous,{...page,key:last.next as string}]); }
    catch { setError(true); } finally { setBusy(false); }
  }
  // "Earlier" alone reads as a heading with nothing under it, so the control that opens earlier days says what it does.
  const actionLabel = error ? "Try again" : label === "Earlier" ? "Show earlier days" : label;
  const { language } = usePersonDate();
  const historyStart = !last.next && last.firstDay ? historyStartLabel(last.firstDay, language) : null;
  return (
    <>
      {dayItems ? dayItems.map(item => <div key={item.day}>{item.content}</div>) : <>
        <div>{chunkContent(initial)}</div>
        {pages.map(page => <div key={page.key}>{chunkContent(page)}</div>)}
      </>}
      {error ? <p role="alert">Couldn’t load more history.</p> : null}
      {last?.next && load ? (
        <div>
          <Button tone={error || label === "Earlier" ? "outlined" : "quiet"} disabled={busy} onClick={append} type="button">
            {busy ? "Loading…" : actionLabel}
          </Button>
        </div>
      ) : null}
      {historyStart ? <p className="rr-g-second">{historyStart}</p> : null}
    </>
  );
}
