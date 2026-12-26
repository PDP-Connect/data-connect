// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ExplorerWordSearch } from "@pdpp/operator-ui/components/views/explorer-utils";
import { type SearchBackStep, searchBack, waitFor, whenPageVisible } from "./search-back.ts";

interface Place {
  cursor: string;
  read: "fill" | "next";
  /** Whether the results belong to the last screen shown or to the one after it, also when a later step fills that one. */
  screen: "last" | "new";
  tookMs: number;
}

export interface SearchBackState {
  /** The date the search got to, while it is not done. */
  backTo: string | null;
  phase: "idle" | "searching" | "stopped" | "failed";
}

const NOTHING_YET = { backTo: null, cursor: null, phase: "idle" } as const;

/**
 * Keeps a "Newest first" search going until the screen has new results or nothing is left, and stops when asked.
 * `onFound` shows the last screen again or a new one after it; the page then comes back with that screen's cursor.
 */
export function useSearchBack({
  onFound,
  step,
  words,
}: {
  onFound: (cursor: string, screen: "last" | "new") => void;
  step: (cursor: string, read: "fill" | "next") => Promise<SearchBackStep>;
  words: ExplorerWordSearch | null;
}): SearchBackState & { next: () => void; resume: () => void; stop: () => void } {
  const cursor = words?.cursor ?? null;
  const unfinished = Boolean(words?.searchedBackTo);
  const [state, setState] = useState<SearchBackState & { cursor: string | null }>(NOTHING_YET);
  // State of an earlier screen is not this one's.
  const current = state.cursor === cursor ? state : NOTHING_YET;
  const running = useRef<AbortController | null>(null);
  // Where a stopped or failed search goes on.
  const place = useRef<Place | null>(null);

  const run = (from: Place) => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    place.current = from;
    searchBack({
      ...from,
      onStep: (done) => {
        place.current = { cursor: done.cursor, read: "fill", screen: from.screen, tookMs: done.tookMs };
        setState((now) => ({ backTo: done.searchedBackTo ?? now.backTo, cursor, phase: "searching" }));
      },
      signal: controller.signal,
      step,
      wait: waitFor,
      whenVisible: whenPageVisible,
    }).then(
      (last) => {
        if (last) onFound(last.cursor, from.screen);
      },
      () => {
        if (!controller.signal.aborted) setState((now) => ({ backTo: now.backTo, cursor, phase: "failed" }));
      }
    );
  };
  // A new cursor is a new screen. `tookMs` changes with every read of the same screen and must not restart it.
  const runScreen = useEffectEvent((at: string) => run({ cursor: at, read: "fill", screen: "last", tookMs: words?.tookMs ?? 0 }));

  useEffect(() => {
    if (cursor === null) return;
    place.current = null;
    if (unfinished) runScreen(cursor);
    return () => {
      running.current?.abort();
      setState(NOTHING_YET);
    };
  }, [cursor, unfinished]);

  const press = (from: Place) => {
    setState({ backTo: current.backTo, cursor, phase: "searching" });
    run(from);
  };
  const stop = () => {
    running.current?.abort();
    setState({ backTo: current.backTo, cursor, phase: "stopped" });
  };
  const resume = () => {
    if (place.current) press(place.current);
  };
  const next = () => {
    if (cursor !== null) press({ cursor, read: "next", screen: "new", tookMs: 0 });
  };
  return { backTo: current.backTo, next, phase: unfinished && current.phase === "idle" ? "searching" : current.phase, resume, stop };
}
