"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The opening's picture: source tiles resting on the painting around one card. The card shows one moment at a
// time. The tiles a moment drew on wake up, and a thread runs from each to the card. The page renders every
// card and tile on the server; this file only chooses which moment shows, and draws the threads.
// With no script the first moment shows. With reduced motion nothing advances on its own; the tabs still work.
// With two cards or more the tabs and their progress lines turn the cards; one card is shown alone, with no tabs and nothing that
// advances; no card, and nothing is drawn. When the browser learns of a newer catalog (stage-live.ts), a card that draws on a service it
// no longer lists at all is taken away, with its tab, and so is that service's mark; the stage then follows the same rules for the cards left.
// A mark of a service in development has a dashed edge, like its chip on the wall, and a key under the tabs says what the edge means.
// The mark at position i of `tiles` rests at place i (stage-spots.ts); a mark past the last place has none on a laptop. On a phone the marks are one
// block above the card, the first PHONE_MARKS of markOrder.

import { type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { IN_DEVELOPMENT } from "./catalog.ts";
import { type BuiltService, cardShowing, inDevelopment, liveServices, noLiveServices, stageNow, subscribeLiveServices, tabColumns } from "./stage-live.ts";
import { markOrder, PHONE_MARKS, spotsFor } from "./stage-spots.ts";

export interface StageTile extends BuiltService {
  readonly mark: ReactNode;
}

interface Thread {
  readonly id: string;
  readonly d: string;
}

export function Stage({
  cards,
  drawnFrom,
  label,
  tabs,
  tiles,
}: {
  /** One card per moment, already drawn. */
  readonly cards: readonly ReactNode[];
  /** For each moment, every service it draws on: the tiles it wakes, and what a newer catalog must still list for the card to stay. */
  readonly drawnFrom: readonly (readonly string[])[];
  readonly label: string;
  readonly tabs: readonly string[];
  readonly tiles: readonly StageTile[];
}) {
  const [chosen, setChosen] = useState(0);
  const [turn, setTurn] = useState(0);
  const [onScreen, setOnScreen] = useState(false);
  const [threads, setThreads] = useState<{ readonly box: string; readonly lines: readonly Thread[] }>({ box: "0 0 1 1", lines: [] });
  const stage = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);

  // The cards that stay: all of them as built, fewer once a newer catalog no longer lists a service one of them draws on.
  const newer = useSyncExternalStore(subscribeLiveServices, liveServices, noLiveServices);
  const now = stageNow(drawnFrom, tiles.map((tile) => tile.id), newer?.onWall ?? null);
  // When the card showing is the one that went, the first of those left shows (state set during render, so no frame shows a card that has gone).
  const first = cardShowing(now.cards, chosen);
  if (first !== chosen) {
    setChosen(first);
    setTurn((value) => value + 1);
  }
  const active = chosen;
  const position = now.cards.indexOf(active);
  const awake = drawnFrom[active] ?? [];
  // Each mark rests at the place of its own position in `tiles`; the phone shows the marks of services a card draws on first, then the rest, up to PHONE_MARKS.
  const spots = spotsFor(tiles.length);
  const placed = markOrder(tiles, drawnFrom);
  const building = new Set(tiles.filter((tile) => inDevelopment(tile, newer)).map((tile) => tile.id));

  const show = (index: number) => {
    setChosen(index);
    setTurn((value) => value + 1);
  };

  // A thread from each waking tile to the near edge of the card, spread along that edge.
  const measure = useCallback(() => {
    const stageBox = stage.current?.getBoundingClientRect();
    const cardBox = card.current?.getBoundingClientRect();
    if (!stage.current || !stageBox || !cardBox) return;
    const lines: Thread[] = [];
    const sides = { left: [] as { id: string; x: number; y: number }[], right: [] as { id: string; x: number; y: number }[] };
    for (const id of drawnFrom[active] ?? []) {
      const tile = stage.current.querySelector<HTMLElement>(`[data-tile="${id}"]`);
      if (!tile || tile.offsetParent === null) continue;
      const box = tile.getBoundingClientRect();
      const x = box.left + box.width / 2 - stageBox.left;
      const y = box.top + box.height / 2 - stageBox.top;
      (x < cardBox.left - stageBox.left ? sides.left : sides.right).push({ id, x, y });
    }
    for (const side of ["left", "right"] as const) {
      const from = sides[side].sort((a, b) => a.y - b.y);
      const edge = (side === "left" ? cardBox.left : cardBox.right) - stageBox.left;
      from.forEach((tile, index) => {
        const y = cardBox.top - stageBox.top + (cardBox.height * (index + 1)) / (from.length + 1);
        const reach = (edge - tile.x) * 0.55;
        lines.push({ d: `M${tile.x.toFixed(1)} ${tile.y.toFixed(1)}C${(tile.x + reach).toFixed(1)} ${tile.y.toFixed(1)} ${(edge - reach).toFixed(1)} ${y.toFixed(1)} ${edge.toFixed(1)} ${y.toFixed(1)}`, id: tile.id });
      });
    }
    setThreads({ box: `0 0 ${stageBox.width.toFixed(0)} ${stageBox.height.toFixed(0)}`, lines });
  }, [active, drawnFrom]);

  useLayoutEffect(measure, [measure]);

  // Where the tabs are too many for one row and do not wrap, they scroll sideways; keep the one showing in view without moving the page.
  useEffect(() => {
    const list = tabList.current;
    const tab = list?.children[position];
    if (!list || !(tab instanceof HTMLElement)) return;
    list.scrollTo({ behavior: "smooth", left: tab.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2 });
  }, [position]);

  // With no card left there is no stage: the painted panel and the button under it go, and the button among the others shows.
  const none = now.cards.length === 0;
  useEffect(() => {
    const opening = document.querySelector<HTMLElement>(".site-open");
    if (none && opening) opening.dataset.stage = "none";
  }, [none]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const watchSize = new ResizeObserver(measure);
    watchSize.observe(element);
    const watchScreen = new IntersectionObserver(([entry]) => setOnScreen(Boolean(entry?.isIntersecting)), { threshold: 0.35 });
    watchScreen.observe(element);
    return () => {
      watchSize.disconnect();
      watchScreen.disconnect();
    };
  }, [measure]);

  if (none) return null;

  return (
    <div className="site-stage" data-on-screen={onScreen}>
      <div className="site-stage__field" ref={stage}>
        <svg aria-hidden="true" className="site-stage__threads" preserveAspectRatio="none" viewBox={threads.box}>
          {threads.lines.map((thread) => (
            <path className="site-stage__thread" d={thread.d} key={`${turn}-${thread.id}`} pathLength={1} />
          ))}
        </svg>
        <div aria-hidden="true" className="site-stage__tiles">
          {placed.map((tile, rank) => {
            const own = tiles.indexOf(tile);
            const spot = spots[own];
            return (
              <span
                className="site-tile"
                data-awake={awake.includes(tile.id)}
                data-gone={now.gone.includes(tile.id) ? "true" : undefined}
                data-phone={rank < PHONE_MARKS ? undefined : "off"}
                data-size={spot?.size}
                data-spot={spot ? undefined : "none"}
                data-tier={building.has(tile.id) ? "development" : "offered"}
                data-tile={tile.id}
                key={tile.id}
                style={{ "--drift": (own * 37) % 11, "--x": spot?.x, "--y": spot?.y } as CSSProperties}
              >
                <span className="site-tile__body">{tile.mark}</span>
              </span>
            );
          })}
        </div>
        <div className="site-stage__card" ref={card}>
          {now.cards.map((index) => (
            <div aria-hidden={index !== active} className="site-stage__moment" data-active={index === active} key={`${index}-${tabs[index]}`}>
              {cards[index]}
            </div>
          ))}
        </div>
      </div>
      {now.cards.length > 1 ? (
        <div aria-label={label} className="site-stage__tabs" ref={tabList} role="tablist" style={{ "--site-tab-columns": tabColumns(now.cards.length) } as CSSProperties}>
          {now.cards.map((index) => (
            <button aria-selected={index === active} className="site-stage__tab" key={`${index}-${tabs[index]}`} onClick={() => show(index)} role="tab" type="button">
              {tabs[index]}
              {index === active ? <span className="site-stage__progress" key={turn} onAnimationEnd={() => show(now.cards[(now.cards.indexOf(active) + 1) % now.cards.length] ?? 0)} /> : null}
            </button>
          ))}
        </div>
      ) : null}
      {building.size > 0 ? (
        <p className="site-legend site-stage__key">
          <span className="site-legend__item">
            <span aria-hidden="true" className="site-legend__swatch" data-tier="development" />
            {IN_DEVELOPMENT}
          </span>
        </p>
      ) : null}
    </div>
  );
}
