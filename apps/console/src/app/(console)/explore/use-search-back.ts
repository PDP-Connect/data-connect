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
  const [state, setState] = useState<SearchBackState & { cursor: string | null }>({ backTo: null, cursor: null, phase: "idle" });
  const running = useRef<AbortController | null>(null);
  // Where a stopped or failed search goes on.
  const place = useRef<Place | null>(null);

  const run = useEffectEvent((from: Place) => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    place.current = from;
    setState({ backTo: words?.searchedBackTo ?? null, cursor, phase: "searching" });
    searchBack({
      ...from,
      onStep: (done) => {
        place.current = { cursor: done.cursor, read: "fill", screen: from.screen, tookMs: done.tookMs };
        setState((now) => ({ ...now, backTo: done.searchedBackTo ?? now.backTo }));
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
        if (!controller.signal.aborted) setState((now) => ({ ...now, phase: "failed" }));
      }
    );
    return controller;
  });

  useEffect(() => {
    if (cursor === null) return;
    place.current = null;
    if (unfinished) run({ cursor, read: "fill", screen: "last", tookMs: words?.tookMs ?? 0 });
    return () => running.current?.abort();
    // A new cursor is a new screen. `tookMs` changes with every read of the same screen and must not restart it.
  }, [cursor, unfinished]);

  const stop = () => {
    running.current?.abort();
    setState((now) => ({ ...now, phase: "stopped" }));
  };
  const resume = () => {
    const from = place.current;
    if (from) start({ ...from });
  };
  const next = () => {
    if (cursor !== null) start({ cursor, read: "next", screen: "new", tookMs: 0 });
  };
  // An effect event may only be called from an effect, so a press sets what the effect below starts.
  const [pressed, start] = useState<Place | null>(null);
  useEffect(() => {
    if (pressed) run(pressed);
  }, [pressed]);

  // State of an earlier screen is not this one's.
  const current = state.cursor === cursor ? state : { backTo: null, phase: "idle" as const };
  return { backTo: current.backTo, next, phase: unfinished && current.phase === "idle" ? "searching" : current.phase, resume, stop };
}
