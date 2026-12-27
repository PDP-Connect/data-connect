// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { OverTimeChart } from "./over-time-chart.tsx";

(globalThis as typeof globalThis & { React: typeof React; IS_REACT_ACT_ENVIRONMENT: boolean }).React = React;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const START = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
function chart(counts: number[], unplaced = 0) {
  return <OverTimeChart
    descriptorKind="complete_chronological"
    series={{
      granularity: "day", partial: false,
      total: counts.reduce((sum, count) => sum + count, unplaced),
      unplaced,
      buckets: counts.map((count, i) => ({
        key: new Date(START + i * DAY).toISOString(),
        startMs: START + i * DAY, endMs: START + (i + 1) * DAY, count,
      })),
    }}
    since="" until="" onSelectRange={() => undefined}
  />;
}

async function view(check: (render: (counts: number[], unplaced?: number) => Promise<void>) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/explore" });
  const previous = {
    window: globalThis.window, document: globalThis.document,
    HTMLElement: globalThis.HTMLElement, Element: globalThis.Element,
  };
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
  });
  const root = createRoot(document.getElementById("root")!);
  try {
    await check(async (counts, unplaced) => act(async () => root.render(chart(counts, unplaced))));
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    dom.window.close();
  }
}
const bars = () => [...document.querySelectorAll<HTMLElement>(".rr-x-chart__bar")];
const fills = () => [...document.querySelectorAll<HTMLElement>(".rr-x-chart__bar-fill")].map(fill => fill.style.height);
const peak = () => document.querySelector(".rr-x-chart__total")?.textContent?.replace(/\s+/gu, " ");

test("chart peak and bar heights agree with the supplied counts before and after new counts arrive", async () => {
  await view(async render => {
    await render([10, 20, 40, 10, 10, 10, 10], 25);
    assert.equal(peak(), "Peak: 40 records");
    assert.deepEqual(fills().slice(0, 3), ["25%", "50%", "100%"]);
    await render([10, 80, 40, 10, 10, 10, 10], 25);
    assert.equal(peak(), "Peak: 80 records");
    assert.deepEqual(fills().slice(0, 3), ["12.5%", "100%", "50%"]);
  });
});

test("an interior zero-count day stays present as a labelled baseline tick", async () => {
  await view(async render => {
    await render([10, 10, 10, 0, 10, 10, 10, 10]);
    assert.equal(bars().length, 8);
    const empty = bars()[3]!;
    assert.match(empty.getAttribute("aria-label") ?? "", /0\s+records$/u);
    assert.equal(fills()[3], "0%");
    assert.equal(empty.classList.contains("is-empty"), true);
    assert.equal(bars()[2]!.classList.contains("is-empty"), false);
    assert.equal(bars()[4]!.classList.contains("is-empty"), false);
  });
});

test("chart auto-fit trims a negligible outlier without hiding a meaningful edge bucket", async () => {
  await view(async render => {
    await render([1, 20, 200, 150, 150, 150, 150, 150, 0]);
    // Out of 971 dated records, one is below the edge budget; twenty are not.
    const labels = bars().map(bar => bar.getAttribute("aria-label") ?? "");
    assert.equal(labels.length, 7);
    assert.match(labels[0]!, /20\s+records$/u);
    assert.ok(!labels.some(label => /\b1\s+record$/u.test(label)));
    assert.match(labels.at(-1)!, /150\s+records$/u);
  });
});
