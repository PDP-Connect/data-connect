"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { usePathname } from "next/navigation";
import { useLayoutEffect } from "react";

const STORAGE_KEY = "pdpp.readingPlaces";
const PLACES_KEPT = 50;
/** What a person does to move the page themselves. */
const OWN_MOVES = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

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
    let target = kept.get(entry());

    let growth: MutationObserver | null = null;
    const settle = () => {
      target = undefined;
      growth?.disconnect();
    };
    function restore() {
      if (target === undefined || !content) return;
      content.scrollTop = target;
      if (Math.abs(content.scrollTop - target) <= 1) settle();
    }
    restore();
    // The rest of the page can still be on its way.
    if (target !== undefined) {
      growth = new MutationObserver(restore);
      growth.observe(content, { childList: true, subtree: true });
    }

    const remember = () => {
      // The address changes before the page does: that scroll still belongs to the page before.
      if (target !== undefined || window.location.pathname !== page) return;
      const key = entry();
      kept.delete(key);
      kept.set(key, content.scrollTop);
      for (const oldest of kept.keys()) {
        if (kept.size <= PLACES_KEPT) break;
        kept.delete(oldest);
      }
    };
    content.addEventListener("scroll", remember, { passive: true });
    window.addEventListener("pagehide", storePlaces);
    document.addEventListener("visibilitychange", storePlaces);
    for (const move of OWN_MOVES) window.addEventListener(move, settle, { passive: true });
    return () => {
      settle();
      content.removeEventListener("scroll", remember);
      window.removeEventListener("pagehide", storePlaces);
      document.removeEventListener("visibilitychange", storePlaces);
      for (const move of OWN_MOVES) window.removeEventListener(move, settle);
    };
  }, [shown, pathname]);
}
