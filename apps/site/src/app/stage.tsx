"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The opening's picture: source tiles resting on the painting around one card. The card shows one moment at a
// time. The tiles a moment drew on wake up, and a thread runs from each to the card. The page renders every
// card and tile on the server; this file only chooses which moment shows, and draws the threads.
// With no script the first moment shows. With reduced motion nothing advances on its own; the tabs still work.

import { type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface StageTile {
  readonly id: string;
  readonly mark: ReactNode;
}

interface Spot {
  readonly x: number;
  readonly y: number;
  /** 0 small and far, 1 middle, 2 large and near. */
  readonly size: 0 | 1 | 2;
}

// Where each tile rests, in hundredths of the stage: fifteen in the left field, fifteen in the right.
const SPOTS: readonly Spot[] = [
  { size: 2, x: 17.5, y: 21 }, { size: 1, x: 6, y: 13 }, { size: 0, x: 26.5, y: 9 }, { size: 1, x: 9.5, y: 38 }, { size: 2, x: 21.5, y: 50 },
  { size: 0, x: 3.5, y: 58 }, { size: 1, x: 14, y: 68 }, { size: 2, x: 6.5, y: 84 }, { size: 0, x: 24.5, y: 76 }, { size: 1, x: 19, y: 90 },
  { size: 0, x: 12.5, y: 5 }, { size: 0, x: 28, y: 20.5 }, { size: 0, x: 2.5, y: 30 }, { size: 0, x: 27, y: 93 }, { size: 0, x: 15, y: 52 },
  { size: 2, x: 82, y: 19 }, { size: 1, x: 93.5, y: 11 }, { size: 0, x: 73.5, y: 8 }, { size: 1, x: 90, y: 36 }, { size: 2, x: 78.5, y: 49 },
  { size: 0, x: 96.5, y: 55 }, { size: 1, x: 86, y: 67 }, { size: 2, x: 93, y: 83 }, { size: 0, x: 75.5, y: 75 }, { size: 1, x: 81, y: 91 },
  { size: 0, x: 87, y: 4 }, { size: 0, x: 72.5, y: 30 }, { size: 0, x: 97.5, y: 28 }, { size: 0, x: 73, y: 93 }, { size: 0, x: 85, y: 51 },
];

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
  /** For each moment, the tiles it drew on. */
  readonly drawnFrom: readonly (readonly string[])[];
  readonly label: string;
  readonly tabs: readonly string[];
  readonly tiles: readonly StageTile[];
}) {
  const [active, setActive] = useState(0);
  const [turn, setTurn] = useState(0);
  const [onScreen, setOnScreen] = useState(false);
  const [threads, setThreads] = useState<{ readonly box: string; readonly lines: readonly Thread[] }>({ box: "0 0 1 1", lines: [] });
  const stage = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);

  const awake = drawnFrom[active] ?? [];

  const show = (index: number) => {
    setActive(index);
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

  // On a narrow screen the tabs scroll sideways; keep the one showing in view without moving the page.
  useEffect(() => {
    const list = tabList.current;
    const tab = list?.children[active];
    if (!list || !(tab instanceof HTMLElement)) return;
    list.scrollTo({ behavior: "smooth", left: tab.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2 });
  }, [active]);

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

  return (
    <div className="site-stage" data-on-screen={onScreen}>
      <div className="site-stage__field" ref={stage}>
        <svg aria-hidden="true" className="site-stage__threads" preserveAspectRatio="none" viewBox={threads.box}>
          {threads.lines.map((thread) => (
            <path className="site-stage__thread" d={thread.d} key={`${turn}-${thread.id}`} pathLength={1} />
          ))}
        </svg>
        <div aria-hidden="true" className="site-stage__tiles">
          {tiles.map((tile, index) => {
            const spot = SPOTS[index % SPOTS.length];
            if (!spot) return null;
            return (
              <span
                className="site-tile"
                data-awake={awake.includes(tile.id)}
                data-size={spot.size}
                data-tile={tile.id}
                key={tile.id}
                style={{ "--drift": (index * 37) % 11, "--x": spot.x, "--y": spot.y } as CSSProperties}
              >
                <span className="site-tile__body">{tile.mark}</span>
              </span>
            );
          })}
        </div>
        <div className="site-stage__card" ref={card}>
          {cards.map((content, index) => (
            <div aria-hidden={index !== active} className="site-stage__moment" data-active={index === active} key={tabs[index]}>
              {content}
            </div>
          ))}
        </div>
      </div>
      <div aria-label={label} className="site-stage__tabs" ref={tabList} role="tablist">
        {tabs.map((tab, index) => (
          <button aria-selected={index === active} className="site-stage__tab" key={tab} onClick={() => show(index)} role="tab" type="button">
            {tab}
            {index === active ? <span className="site-stage__progress" key={turn} onAnimationEnd={() => show((active + 1) % tabs.length)} /> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
