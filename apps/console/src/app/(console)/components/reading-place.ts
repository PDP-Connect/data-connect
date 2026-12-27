"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { usePathname } from "next/navigation";
import { useLayoutEffect } from "react";

const STORAGE_KEY = "pdpp.readingPlaces";
const PLACES_KEPT = 50;

/** Scroll position by history entry and page, oldest first. */
let places: Map<string, number> | null = null;

function readPlaces(): Map<string, number> {
  if (places) return places;
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "[]");
    places = new Map(Array.isArray(stored) ? stored : []);
  } catch {
    places = new Map();
  }
  return places;
}

function storePlaces(): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...readPlaces()]));
  } catch {
    // Without storage the places last until the next reload.
  }
}

type HistoryEntry = { key: string; url: string | null };
type Navigation = EventTarget & { currentEntry: HistoryEntry | null };

/** Missing in a browser without the Navigation API: there a new visit to a page cannot be told from a return to it. */
function browserNavigation(): Navigation | undefined {
  return (window as Window & { navigation?: Navigation }).navigation;
}

function historyEntryKey(): string | null {
  return browserNavigation()?.currentEntry?.key ?? null;
}

/**
 * The shell's content area scrolls, not the window, so the browser does not keep its place. Keep it for each history
 * entry, and put the reader back when that entry is shown again: after Back or Forward, after a reload, and after the
 * account gate stood in for the page.
 */
export function useReadingPlace(shown: boolean): void {
  const pathname = usePathname();
  useLayoutEffect(() => {
    const content = document.querySelector<HTMLElement>(".rr-content");
    if (!shown || !content) return;
    const page = window.location.pathname;
    // A page that replaces another takes over its history entry, but not its place.
    const placeKey = (key: string | null) => `${key ?? ""} ${page}`;
    const entry = () => placeKey(historyEntryKey());
    const kept = readPlaces();
    if (historyEntryKey() === null) for (const other of [...kept.keys()]) if (other !== entry()) kept.delete(other);
    /** The place of one entry that its page is still too short for. */
    let waiting: { key: string; top: number } | null = null;
    let growth: MutationObserver | null = null;
    const end = () => content.scrollHeight - content.clientHeight;
    let reach = end();
    const stopWaiting = () => {
      waiting = null;
      growth?.disconnect();
    };
    const restore = () => {
      if (!waiting) return;
      if (window.location.pathname !== page || entry() !== waiting.key) return stopWaiting();
      content.scrollTop = waiting.top;
      if (Math.abs(content.scrollTop - waiting.top) <= 1) stopWaiting();
    };
    const returnToPlace = () => {
      stopWaiting();
      const key = entry();
      const top = kept.get(key);
      if (window.location.pathname !== page || top === undefined) return;
      waiting = { key, top };
      restore();
      if (!waiting) return;
      growth = new MutationObserver(restore);
      growth.observe(content, { childList: true, subtree: true });
    };
    const keep = (key: string, top: number) => {
      kept.delete(key);
      kept.set(key, top);
      for (const oldest of kept.keys()) {
        if (kept.size <= PLACES_KEPT) break;
        kept.delete(oldest);
      }
    };
    const onScroll = () => {
      // The address changes before the page does: that scroll still belongs to the page before.
      if (window.location.pathname !== page) return;
      const key = entry();
      const top = content.scrollTop;
      const before = reach;
      reach = end();
      if (top >= reach - 1) {
        if (waiting?.key === key) return;
        // The page got shorter under the reader, as when it loads again: that is not their move.
        if (reach < before && (kept.get(key) ?? 0) > top) return returnToPlace();
      }
      stopWaiting();
      keep(key, top);
    };
    // A view that is never scrolled has a place too: noted when its page opens, and when the browser leaves it.
    const note = (key: string) => {
      if (!kept.has(key)) keep(key, content.scrollTop);
    };
    const onEntryChange = (event: Event) => {
      const { from } = event as Event & { from: HistoryEntry };
      if (from.url && new URL(from.url).pathname === page) note(placeKey(from.key));
    };
    note(entry());
    returnToPlace();
    content.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", storePlaces);
    document.addEventListener("visibilitychange", storePlaces);
    // Back between two views of one page (another filter) changes only the entry.
    window.addEventListener("popstate", returnToPlace);
    browserNavigation()?.addEventListener("currententrychange", onEntryChange);
    return () => {
      stopWaiting();
      content.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", storePlaces);
      document.removeEventListener("visibilitychange", storePlaces);
      window.removeEventListener("popstate", returnToPlace);
      browserNavigation()?.removeEventListener("currententrychange", onEntryChange);
      storePlaces();
    };
  }, [shown, pathname]);
}
