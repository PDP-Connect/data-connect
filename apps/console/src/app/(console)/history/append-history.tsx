// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { Fragment, useState, type ReactNode } from "react";
import { Button } from "../components/button.tsx";
import { RowGroups, type ListGroupData } from "../components/row.tsx";
import { mergeHistory, type HistoryItem } from "./merge-history.ts";
import { personDay, personDayHeading, type PersonZone } from "./day-cut.ts";
import { usePersonDate } from "./person-date-context.tsx";
type HistoryGroup = { group: ListGroupData; orders: Record<string, string> };
type HistoryContent = ReactNode | HistoryGroup;
export type HistoryPageChunk = { next: string | null; firstDay?: string | null; notice?: ReactNode; items: HistoryItem<HistoryContent>[] };
const isGroup = (value: HistoryContent): value is HistoryGroup =>
  Boolean(value && typeof value === "object" && "group" in value && "orders" in value);
function joinGroups(older: HistoryContent, newer: HistoryContent): HistoryContent {
  if (!isGroup(older) || !isGroup(newer)) return newer;
  const orders = { ...older.orders, ...newer.orders };
  const rows = [...new Map([...older.group.rows, ...newer.group.rows].map(row => [row.id, row])).values()]
    .sort((a,b) => (orders[b.id] ?? "").localeCompare(orders[a.id] ?? "") || a.id.localeCompare(b.id));
  return { group: { ...newer.group, rows }, orders };
}
const draw = (value: HistoryContent) => isGroup(value) ? <RowGroups groups={[value.group]} /> : value;
export function historyStartLabel(day: string, language: string, now = Date.now(), zone: PersonZone = 0): string {
  // The day headings above this line write days one way; so does this sentence. Like them, it
  // leaves out the year when the day falls in the reader's current year, taken in the reader's zone.
  return `History starts ${personDayHeading(day,language,personDay(now,zone).slice(0,4))}.`;
}
export function AppendHistory({ initial, load, label, empty }: { empty?: ReactNode; initial: HistoryPageChunk; load?: (cursor: string)=>Promise<HistoryPageChunk>; label: "Earlier" | "Show more" }) {
  const [pages,setPages]=useState<(HistoryPageChunk & {key:string})[]>([]);
  const [busy,setBusy]=useState(false);const [error,setError]=useState(false);
  const [previousInitial, setPreviousInitial] = useState(initial);
  const [bridged, setBridged] = useState<HistoryItem<HistoryContent>[]>([]);
  const merged = mergeHistory(initial.items, pages.flatMap(page => page.items), bridged, previousInitial.items, Boolean(pages.length || busy), joinGroups);
  if (initial !== previousInitial) {
    setPreviousInitial(initial);
    setBridged(merged.bridged);
  }
  const last=pages[pages.length-1] ?? initial;
  async function append() {
    if (!last?.next || !load || busy) return;
    setBusy(true);setError(false);
    try { const page=await load(last.next); setPages(previous=>[...previous,{...page,key:last.next as string}]); }
    catch { setError(true); } finally { setBusy(false); }
  }
  // "Earlier" alone reads as a heading with nothing under it, so the control that opens earlier days says what it does.
  const actionLabel = error ? "Try again" : label === "Earlier" ? "Show earlier days" : label;
  const { language, zone } = usePersonDate();
  const historyStart = !last.next && last.firstDay ? historyStartLabel(last.firstDay, language, undefined, zone) : null;
  return (
    <>
      {initial.notice ?? pages.find(page => page.notice)?.notice}
      {merged.items.map(item => <Fragment key={item.key}>{draw(item.content)}</Fragment>)}
      {!merged.items.length && !last.next && !busy && !error ? empty : null}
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
