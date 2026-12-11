// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useState, type ReactNode } from "react";
import { Button } from "../components/button.tsx";
export interface HistoryPageChunk { content: ReactNode; next: string | null; firstDay?: string | null }
export function historyStartLabel(day: string): string {
  return `History starts ${new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric",timeZone:"UTC"})}.`;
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
  const actionLabel = error ? "Try again" : label;
  const historyStart = !last.next && last.firstDay ? historyStartLabel(last.firstDay) : null;
  return (
    <>
      <div>{initial.content}</div>
      {pages.map(page => <div key={page.key}>{page.content}</div>)}
      {error ? <p role="alert">Couldn’t load more history.</p> : null}
      {last?.next && load ? (
        <div>
          <Button tone="quiet" disabled={busy} onClick={append} type="button">
            {busy ? "Loading…" : actionLabel}
          </Button>
        </div>
      ) : null}
      {historyStart ? <p className="rr-g-second">{historyStart}</p> : null}
    </>
  );
}
