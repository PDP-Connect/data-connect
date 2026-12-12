// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useState, type ReactNode } from "react";
import { Button } from "../components/button.tsx";
import { personDay, personDayHeading } from "./day-cut.ts";
import { usePersonDate } from "./person-date-context.tsx";
export interface HistoryPageChunk { content: ReactNode; next: string | null; firstDay?: string | null }
export function historyStartLabel(day: string, language: string, now = Date.now()): string {
  // The day headings above this line write days one way; so does this sentence.
  return `History starts ${personDayHeading(day,language,personDay(now,0).slice(0,4))}.`;
}
export function AppendHistory({ initial, load, label }: { initial: HistoryPageChunk; load?: (cursor: string)=>Promise<HistoryPageChunk>; label: "Earlier" | "Show more" }) {
  const [pages,setPages]=useState<(HistoryPageChunk & {key:string})[]>([]);
  const [busy,setBusy]=useState(false);const [error,setError]=useState(false);
  const last=pages[pages.length-1] ?? initial;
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
      <div>{initial.content}</div>
      {pages.map(page => <div key={page.key}>{page.content}</div>)}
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
