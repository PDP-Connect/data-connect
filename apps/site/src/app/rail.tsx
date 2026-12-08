"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A rail of panels you scroll sideways. It works with no script (plain overflow scroll, snap points); this file
// only adds two arrow buttons, which appear once the script runs and disable at the ends.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

export function Rail({ children, label }: { children: ReactNode; label: string }) {
  const scroller = useRef<HTMLUListElement>(null);
  const [ready, setReady] = useState(false);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(false);

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    setAtStart(el.scrollLeft <= 1);
    setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    setReady(true);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  const go = (direction: 1 | -1) => {
    const el = scroller.current;
    const first = el?.firstElementChild as HTMLElement | null;
    if (!el || !first) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ behavior: reduced ? "auto" : "smooth", left: direction * (first.offsetWidth + 24) });
  };

  return (
    <div className="site-rail">
      <ul aria-label={label} className="site-rail__scroller" onScroll={measure} ref={scroller} tabIndex={0}>
        {children}
      </ul>
      <div className="site-rail__arrows" hidden={!ready}>
        <button aria-label="Previous" className="site-rail__arrow" disabled={atStart} onClick={() => go(-1)} type="button">
          <span aria-hidden="true">←</span>
        </button>
        <button aria-label="Next" className="site-rail__arrow" disabled={atEnd} onClick={() => go(1)} type="button">
          <span aria-hidden="true">→</span>
        </button>
      </div>
    </div>
  );
}
