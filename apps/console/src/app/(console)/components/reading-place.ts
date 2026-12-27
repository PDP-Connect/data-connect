"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { usePathname } from "next/navigation";
import { useLayoutEffect } from "react";

const STORAGE_KEY = "pdpp.readingPlaces";
const PLACES_KEPT = 50;

/** Scroll position by history entry, oldest first. */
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

/** Null in a browser without the Navigation API: there a new visit to a page cannot be told from a return to it. */
function historyEntryKey(): string | null {
  const { navigation } = window as Window & { navigation?: { currentEntry: { key: string } | null } };
  return navigation?.currentEntry?.key ?? null;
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
    const entry = () => historyEntryKey() ?? page;
    const kept = readPlaces();
    if (historyEntryKey() === null) for (const other of [...kept.keys()]) if (other !== page) kept.delete(other);
    let target: number | undefined;
    let growth: MutationObserver | null = null;
    const settle = () => {
      target = undefined;
      growth?.disconnect();
    };
    const restore = () => {
      if (target === undefined) return;
      content.scrollTop = target;
      if (Math.abs(content.scrollTop - target) <= 1) settle();
    };
    const returnToEntry = () => {
      settle();
      if (window.location.pathname !== page) return;
      target = kept.get(entry());
      restore();
      if (target === undefined) return;
      // The rest of the page can still be on its way.
      growth = new MutationObserver(restore);
      growth.observe(content, { childList: true, subtree: true });
    };
    const remember = () => {
      // The address changes before the page does: that scroll still belongs to the page before.
      if (window.location.pathname !== page) return;
      if (target !== undefined) {
        // At its end, a page that is still too short stopped there. Anywhere else, somebody moved it.
        if (content.scrollTop >= content.scrollHeight - content.clientHeight - 1) return;
        settle();
      }
      const key = entry();
      kept.delete(key);
      kept.set(key, content.scrollTop);
      for (const oldest of kept.keys()) {
        if (kept.size <= PLACES_KEPT) break;
        kept.delete(oldest);
      }
    };
    returnToEntry();
    content.addEventListener("scroll", remember, { passive: true });
    window.addEventListener("pagehide", storePlaces);
    document.addEventListener("visibilitychange", storePlaces);
    // Back between two views of one page (another filter) changes only the entry.
    window.addEventListener("popstate", returnToEntry);
    return () => {
      settle();
      content.removeEventListener("scroll", remember);
      window.removeEventListener("pagehide", storePlaces);
      document.removeEventListener("visibilitychange", storePlaces);
      window.removeEventListener("popstate", returnToEntry);
      storePlaces();
    };
  }, [shown, pathname]);
}
