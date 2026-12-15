"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The wall of services, kept current. The page is built with every chip, its status and both counts in the HTML;
// this file reads /catalog.json once and, when the published catalog is newer, sets each chip's status, drops the chip
// of a service the catalog does not list, adds the services the page does not show to the "New" card, and sets every
// count. It tells the opening's stage which services the catalog offers (stage-live.ts), from this one fetch. It also fills the wall
// in once as it comes into view, the legend counting the chips that are in. With no script, or if the fetch fails, the built page stands. With reduced motion, or the wall already on screen, nothing is ever hidden or counted up.

import { useEffect, useRef } from "react";
import { byOffered, countOf, countsAt, fillStep, hiddenAt, IN_DEVELOPMENT, isCountName, isNewer, readCatalog, type WallArea, wallState, type WallTier } from "./catalog.ts";
import { setLiveServices } from "./stage-live.ts";

/** A chip for a service the page was built without: a letter for a mark. Filled in and cloned by the script. */
const CHIP = `<li class="site-chip" data-key="" data-tier="development"><span aria-hidden="true" class="site-chip__letter"></span><span class="site-chip__name"></span><span class="sr-only site-chip__status">, ${IN_DEVELOPMENT}</span></li>`;

/** A CSS time token ("1.1s", "400ms") in milliseconds. */
function millis(value: string): number {
  const number = Number.parseFloat(value);
  if (Number.isNaN(number)) return 0;
  return value.trim().endsWith("ms") ? number : number * 1000;
}

function setCounts(spans: Iterable<HTMLElement>, counts: Record<WallTier, number>) {
  for (const span of spans) {
    const name = span.dataset.count;
    if (isCountName(name)) span.textContent = String(countOf(counts, name));
  }
}

/** Of the copy written twice, for some services offered and for none (count-lines.tsx), the one that fits `counts`. */
export function setLines(lines: Iterable<{ hidden: boolean | string; readonly dataset: { readonly counts?: string } }>, counts: Readonly<Record<WallTier, number>>) {
  for (const line of lines) line.hidden = hiddenAt(line.dataset.counts === "none" ? "none" : "some", counts.offered);
}

export function LiveCatalog({
  areas,
  builtAt,
  follow,
  sameService,
}: {
  areas: readonly WallArea[];
  builtAt: string;
  /** Whether to ask for a newer catalog. False in a preview build, which stands on the catalog it was built with: the fill still runs, the store is never set. */
  follow: boolean;
  sameService: Readonly<Record<string, string>>;
}) {
  const template = useRef<HTMLTemplateElement>(null);

  useEffect(() => {
    const section = template.current?.closest("section");
    const list = section?.querySelector<HTMLElement>(".site-areas");
    const fresh = section?.querySelector<HTMLElement>('[data-area="more"]');
    if (!section || !list) return;

    const chips = () => [...list.querySelectorAll<HTMLElement>(".site-chip[data-key]")];
    const tiers = () => chips().map((chip) => (chip.dataset.tier === "offered" ? "offered" : "development") as WallTier);
    const legend = () => section.querySelectorAll<HTMLElement>("[data-count]");
    const elsewhere = () => [...document.querySelectorAll<HTMLElement>("[data-count]")].filter((span) => !section.contains(span));
    const legendLines = () => section.querySelectorAll<HTMLElement>("[data-counts]");
    const linesElsewhere = () => [...document.querySelectorAll<HTMLElement>("[data-counts]")].filter((line) => !section.contains(line));
    const final = () => countsAt(tiers(), Number.POSITIVE_INFINITY);

    let phase: "wait" | "filling" | "done" = "done";
    let frame = 0;
    const style = getComputedStyle(list);

    function finish() {
      phase = "done";
      list?.setAttribute("data-fill", "done");
      setCounts(legend(), final());
      setLines(legendLines(), final());
    }

    function fill() {
      phase = "filling";
      const start = performance.now();
      const duration = millis(style.getPropertyValue("--site-fill-time"));
      const tick = (now: number) => {
        const all = chips();
        const step = fillStep(all.length, duration);
        const shown = step > 0 ? Math.floor((now - start) / step) + 1 : all.length;
        all.slice(0, shown).forEach((chip) => chip.setAttribute("data-in", ""));
        setCounts(legend(), countsAt(tiers(), shown));
        if (shown >= all.length) finish();
        else frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    }

    // Fill only when the wall is still below the fold and the visitor has not asked for less motion.
    let watch: IntersectionObserver | null = null;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const trigger = style.getPropertyValue("--site-fill-trigger").trim();
    const below = list.getBoundingClientRect().top > innerHeight;
    if (!reduced && below && typeof IntersectionObserver === "function") {
      phase = "wait";
      list.setAttribute("data-fill", "wait");
      setCounts(legend(), { development: 0, offered: 0 });
      watch = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          watch?.disconnect();
          fill();
        },
        { rootMargin: trigger || undefined },
      );
      watch.observe(list);
    }

    const abort = new AbortController();
    const stop = () => {
      abort.abort();
      watch?.disconnect();
      cancelAnimationFrame(frame);
      // Never leave the wall hidden or half counted.
      if (phase !== "done") finish();
    };
    // A preview build stands on the catalog it was built with: it asks for no other, so the shared store (stage-live.ts) is never set.
    if (!follow) return stop;

    // The published catalog, if it is newer than the one the page was built with.
    fetch("/catalog.json", { signal: abort.signal })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then((raw: unknown) => {
        const live = readCatalog(raw);
        if (!isNewer(live, { generated_at: builtAt })) return;
        const state = wallState(live, areas, sameService);
        // The opening's stage and the wall's sentence learn of the same catalog from this one fetch: the stage hides a card, and a mark, whose service the
        // catalog no longer lists at all; the sentence leaves out a kind no service of which the catalog still offers.
        setLiveServices(state.tiers);
        // The wall shows only what the catalog lists: a chip for a service the live catalog lacks goes, and an area left
        // with no chip goes with it. The "New" card's own chips are not the wall's and stay.
        for (const chip of chips()) {
          if (fresh?.contains(chip)) continue;
          const tier = chip.dataset.key ? state.tiers[chip.dataset.key] : undefined;
          if (tier) chip.dataset.tier = tier;
          else chip.remove();
        }
        for (const area of list.querySelectorAll<HTMLElement>(".site-area:not([data-area]):not(.site-area--more)")) {
          area.hidden = area.querySelector(".site-chip[data-key]") === null;
        }
        // The areas in the order the build gives them (byOffered), now that the tiers have moved: before "New", which keeps its place before "Yours next".
        const parts = [...list.querySelectorAll<HTMLElement>(".site-area:not([data-area]):not(.site-area--more)")];
        const ordered = byOffered(parts, (part) => part.querySelectorAll('.site-chip[data-tier="offered"]').length);
        if (ordered.some((part, index) => part !== parts[index])) {
          const anchor = fresh ?? list.querySelector(".site-area--more");
          for (const part of ordered) list.insertBefore(part, anchor);
        }
        // Services the page does not show yet: wall services the built catalog lacked, and services the wall does not know.
        const names = new Map(areas.flatMap((area) => area.sources.map((source) => [source.id, source.name] as const)));
        const shown = new Set(chips().map((chip) => chip.dataset.key));
        const arrivals = [
          ...Object.entries(state.tiers).filter(([key]) => !shown.has(key)).map(([key, tier]) => ({ key, name: names.get(key) ?? key, tier })),
          ...state.extras,
        ];
        const target = fresh?.querySelector(".site-area__sources");
        for (const extra of arrivals) {
          if (!target || !template.current || shown.has(extra.key)) continue;
          const chip = template.current.content.firstElementChild?.cloneNode(true);
          if (!(chip instanceof HTMLElement)) continue;
          chip.dataset.key = extra.key;
          chip.dataset.tier = extra.tier;
          const letter = chip.querySelector(".site-chip__letter");
          const name = chip.querySelector(".site-chip__name");
          if (letter) letter.textContent = Array.from(extra.name)[0]?.toUpperCase() ?? "";
          if (name) name.textContent = extra.name;
          if (phase === "done") chip.setAttribute("data-fresh", "");
          target.append(chip);
        }
        if (fresh && arrivals.length > 0) fresh.hidden = false;
        setCounts(elsewhere(), final());
        setLines(linesElsewhere(), final());
        if (phase === "done") {
          setCounts(legend(), final());
          setLines(legendLines(), final());
        }
      })
      .catch(() => {
        // The built page stands.
      });

    return stop;
  }, [areas, builtAt, follow, sameService]);

  return <template dangerouslySetInnerHTML={{ __html: CHIP }} ref={template} />;
}
