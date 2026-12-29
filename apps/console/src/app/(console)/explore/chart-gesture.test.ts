// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { dateChipLabel } from "./explore-date.ts";
import { barsToRange, type Bucket, type BucketSeries, bucketLabel } from "./explore-over-time-chart.ts";
import { chartHeading, OverTimeChart } from "./over-time-chart.tsx";

const HEADING_NOW = Date.parse("2026-12-05T12:00:00Z");

test("chart headings describe the actual granularity and range, in the chip's words", () => {
  assert.equal(chartHeading("day", "", "", "UTC", HEADING_NOW, "en-US"), "Records per day, last month");
  assert.equal(
    chartHeading("month", "2026-01-01", "2026-06-30", "UTC", HEADING_NOW, "en-US"),
    "Records per month · Jan\u00a01 – Jun\u00a030"
  );
  assert.equal(chartHeading("year", "2020-01-01", "", "UTC", HEADING_NOW, "en-US"), "Records per year · Since Jan\u00a01,\u00a02020");
});

test("a range across a year carries the year in the chart caption, in the chip's words", () => {
  // Without the year both ends read "Jan 1".
  const heading = chartHeading("month", "2025-01-01", "2026-01-01", "UTC", HEADING_NOW, "en-US");
  assert.equal(heading, "Records per month · Jan\u00a01,\u00a02025 – Jan\u00a01,\u00a02026");
  assert.equal(heading, `Records per month · ${dateChipLabel("2025-01-01", "2026-01-01", HEADING_NOW, "UTC", "en-US")}`);
  // A window wholly in an earlier year names that year too.
  assert.equal(
    chartHeading("day", "2025-12-04", "2025-12-04", "UTC", HEADING_NOW, "en-US"),
    "Records per day · Dec\u00a04,\u00a02025"
  );
});

test("a one-day window reads as one date in the chart caption and not as a range", () => {
  const LA = "America/Los_Angeles";
  // Dec 4 in Los Angeles: 08:00Z on the 4th to 08:00Z on the 5th.
  const since = "2026-12-04T08:00:00.000Z";
  const until = "2026-12-05T08:00:00.000Z";
  assert.equal(chartHeading("day", since, until, LA, HEADING_NOW, "en-US"), "Records per day · Dec\u00a04");
  assert.equal(dateChipLabel(since, until, HEADING_NOW, LA, "en-US"), "Dec\u00a04");
  assert.equal(
    chartHeading("day", since, "2026-12-08T08:00:00.000Z", LA, HEADING_NOW, "en-US"),
    `Records per day · ${dateChipLabel(since, "2026-12-08T08:00:00.000Z", HEADING_NOW, LA, "en-US")}`
  );
  assert.equal(dateChipLabel(since, "2026-12-08T08:00:00.000Z", HEADING_NOW, LA, "en-US"), "Dec\u00a04 – Dec\u00a07");
});

test("captured chart brushes ignore other pointers, cancel without committing and retain click toggle", async () => {
 const dom=new JSDOM('<div id="root"></div>',{url:"http://localhost"});
 Object.assign(globalThis,{React,window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import("react-dom/client");
 const root=createRoot(dom.window.document.querySelector("#root")!);
 const ranges:Array<{since:string;until:string}>=[];
 const start=Date.UTC(2026,0,1), day=86400000;
 const buckets=Array.from({ length: 7 }, (_, i) =>({key:new Date(start+i*day).toISOString(),startMs:start+i*day,endMs:start+(i+1)*day,count:10}));
 try{
  await act(async()=>root.render(React.createElement(OverTimeChart,{descriptorKind:"complete_chronological",series:{buckets,granularity:"day",total:70,partial:false},since:"",until:"",onSelectRange:r=>ranges.push(r)})));
  const band=dom.window.document.querySelector<HTMLElement>('[role="group"]')!;
  let captured:number|null=null;
  band.setPointerCapture=id=>{captured=id};band.hasPointerCapture=id=>captured===id;band.releasePointerCapture=()=>{captured=null};
  band.getBoundingClientRect=()=>({left:100,width:300}) as DOMRect;
  const bars=band.querySelectorAll('button');
  assert.equal(bars[0]!.getAttribute('aria-pressed'), 'false');
  const pointer=async(target:Element,type:string,x:number,id=1)=>act(async()=>{
   const event=new dom.window.Event(type,{bubbles:true,cancelable:true});
   Object.defineProperties(event,{pointerId:{value:id},isPrimary:{value:id===1},clientX:{value:x}});target.dispatchEvent(event);
  });
  await pointer(bars[0]!,"pointerdown",150);assert.equal(captured,1);
  await pointer(bars[2]!,"pointerdown",350,2);
  await pointer(band,"pointermove",350);
  await pointer(band,"pointercancel",350,2);assert.equal(captured,1);
  await pointer(band,"pointercancel",350);assert.equal(ranges.length,0);assert.equal(captured,null);
  await pointer(bars[0]!,"pointerdown",150);
  await pointer(band,"pointermove",350);
  await pointer(band,"pointerup",350);
  assert.equal(ranges.length,1);assert.ok(Date.parse(ranges[0]!.until)>=buckets[2]!.startMs);
  await act(async()=>bars[0]!.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,detail:1})));
  assert.equal(ranges.length,1,"release click must not replace the brushed range");
  await act(async()=>root.render(React.createElement(OverTimeChart,{descriptorKind:"complete_chronological",series:{buckets,granularity:"day",total:70,partial:false},since:new Date(start).toISOString(),until:new Date(start+day-1).toISOString(),onSelectRange:r=>ranges.push(r)})));
  assert.equal(bars[0]!.getAttribute("aria-pressed"), "true");
  assert.equal(bars[1]!.getAttribute("aria-pressed"), "false");
  await pointer(bars[0]!,"pointerdown",150);await pointer(band,"pointerup",150);
  assert.deepEqual(ranges.at(-1),{since:"",until:""});
 }finally{await act(async()=>root.unmount());dom.window.close()}
});

test("the daily chart needs seven populated days even when the extent spans more days", () => {
  Object.assign(globalThis, { React });
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1);
  const render = (populatedDays: number) => {
    const buckets = Array.from({ length: 14 }, (_, index) => ({
      key: new Date(start + index * day).toISOString(),
      startMs: start + index * day,
      endMs: start + (index + 1) * day,
      count: index % 2 === 0 && index / 2 < populatedDays ? 1 : 0,
    }));
    return renderToStaticMarkup(React.createElement(OverTimeChart, {
      descriptorKind: "complete_chronological",
      series: { buckets, granularity: "day", total: populatedDays, partial: false },
      since: "",
      until: "",
      onSelectRange: () => undefined,
    }));
  };
  assert.equal(render(6), "");
  assert.ok(render(7).includes("Records per day, last month"));
});

test("the chart says how many records have no usable date, and says nothing when none", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1);
  const buckets = Array.from({ length: 14 }, (_, index) => ({
    key: new Date(start + index * day).toISOString(),
    startMs: start + index * day,
    endMs: start + (index + 1) * day,
    count: 1,
  }));
  const render = (unplaced: number | undefined, language = "en-US") => {
    const chart = React.createElement(OverTimeChart, {
      descriptorKind: "complete_chronological",
      series: { buckets, granularity: "day", partial: false, total: 14 + (unplaced ?? 0), ...(unplaced ? { unplaced } : {}) },
      since: "",
      until: "",
      onSelectRange: () => undefined,
    });
    return renderToStaticMarkup(React.createElement(PersonDateProvider, {
      children: chart,
      settings: { language, zone: "UTC" },
    }));
  };
  assert.ok(render(1_205, "de-DE").includes("1.205 records without a usable date"));
  assert.ok(render(3).includes("3 records without a usable date"));
  assert.ok(render(1).includes("1 record without a usable date"));
  assert.equal(render(undefined).includes("without a usable date"), false);
});

// ── Redraw and formatting work during hover and drag ─────────────────────────────────────────────────────
// All series below are invented. The work is counted three ways: React commits of the chart (a Profiler), number
// formatters made (`countWords` makes one per written count: the bar labels and the peak, never the drag read-out),
// and date parts written (`formatToParts`: the bar labels, the caption with a window, and the drag read-out).

const DAY_MS = 86_400_000;

/** A gentle wave with a zero every ninth bucket; the first and last buckets are busy, so the axis is not trimmed. */
function inventedBuckets(length: number, stepMs: number, firstMs = Date.UTC(2026, 10, 1)): Bucket[] {
  return Array.from({ length }, (_, i) => ({
    count: i % 9 === 4 ? 0 : 5 + ((i * 7) % 13),
    endMs: firstMs + (i + 1) * stepMs,
    key: new Date(firstMs + i * stepMs).toISOString(),
    startMs: firstMs + i * stepMs,
  }));
}

function seriesOf(buckets: Bucket[], granularity: BucketSeries["granularity"]): BucketSeries {
  return { buckets, granularity, partial: false, total: buckets.reduce((sum, bucket) => sum + bucket.count, 0) };
}

interface Work {
  commits: number;
  countFormats: number;
  dateFormats: number;
}

/** Count chart commits, number formatters and written date parts until `restore`; `take` reads and resets the counts. */
function countWork() {
  const work: Work = { commits: 0, countFormats: 0, dateFormats: 0 };
  const NumberFormat = Intl.NumberFormat;
  const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  Intl.NumberFormat = new Proxy(NumberFormat, {
    construct(target, args, newTarget) {
      work.countFormats += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  Intl.DateTimeFormat.prototype.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) {
    work.dateFormats += 1;
    return formatToParts.call(this, date);
  };
  return {
    onRender: () => {
      work.commits += 1;
    },
    restore: () => {
      Intl.NumberFormat = NumberFormat;
      Intl.DateTimeFormat.prototype.formatToParts = formatToParts;
    },
    take: (): Work => {
      const taken = { ...work };
      work.commits = 0;
      work.countFormats = 0;
      work.dateFormats = 0;
      return taken;
    },
  };
}

type ChartProps = Parameters<typeof OverTimeChart>[0];

/** Mount the chart in a fresh document, with a band 10px per bar starting at x = 100 and a fake pointer capture. */
async function mountChart(props: ChartProps, onRender: () => void, language = "en-US") {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.querySelector("#root")!);
  const draw = async (next: ChartProps, nextLanguage = language) =>
    act(async () =>
      root.render(
        React.createElement(
          React.Profiler,
          { id: "chart", onRender },
          React.createElement(PersonDateProvider, {
            children: React.createElement(OverTimeChart, next),
            settings: { language: nextLanguage, zone: "UTC" },
          })
        )
      )
    );
  await draw(props);
  const band = dom.window.document.querySelector<HTMLElement>('[role="group"]')!;
  let captured: number | null = null;
  band.setPointerCapture = (id) => {
    captured = id;
  };
  band.hasPointerCapture = (id) => captured === id;
  band.releasePointerCapture = () => {
    captured = null;
  };
  band.getBoundingClientRect = () => ({ left: 100, width: props.series.buckets.length * 10 }) as DOMRect;
  const bars = () => [...band.querySelectorAll<HTMLElement>(".rr-x-chart__bar")];
  const pointer = async (target: Element, type: string, x: number, id = 1) =>
    act(async () => {
      const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { clientX: { value: x }, isPrimary: { value: id === 1 }, pointerId: { value: id } });
      target.dispatchEvent(event);
    });
  /** Pointer x inside bar `i`, `offset` px (0-9) from its left edge. */
  const xOf = (i: number, offset = 5) => 100 + i * 10 + offset;
  const readout = () => dom.window.document.querySelector(".rr-x-chart__readout")?.textContent ?? null;
  const labels = () => bars().map((bar) => bar.getAttribute("aria-label"));
  const close = async () => {
    await act(async () => root.unmount());
    dom.window.close();
  };
  return { band, bars, captured: () => captured, close, dom, draw, labels, pointer, readout, xOf };
}

/** Same-bar moves, then a drag across `across` more bars, from bar `from`; returns the work of each phase. */
async function brushAcross(chart: Awaited<ReturnType<typeof mountChart>>, take: () => Work, from: number, across: number) {
  const { band, bars, pointer, xOf } = chart;
  await pointer(bars()[from]!, "pointerdown", xOf(from));
  const press = take();
  for (let step = 0; step < 20; step += 1) {
    await pointer(band, "pointermove", xOf(from, step % 10));
  }
  const sameBar = take();
  const dir = across < 0 ? -1 : 1;
  for (let k = 1; k <= Math.abs(across); k += 1) {
    await pointer(band, "pointermove", xOf(from + dir * k, 2));
  }
  const crossing = take();
  for (let step = 0; step < 10; step += 1) {
    await pointer(band, "pointermove", xOf(from + across, step));
  }
  const sameEnd = take();
  return { crossing, press, sameBar, sameEnd };
}

test("pointer moves inside one bar redraw nothing, and a drag across bars rewrites only the read-out", async () => {
  const work = countWork();
  try {
    for (const [buckets, granularity] of [
      [inventedBuckets(30, DAY_MS), "day"],
      [inventedBuckets(52, 7 * DAY_MS), "week"],
    ] as const) {
      const ranges: Array<{ since: string; until: string }> = [];
      const chart = await mountChart(
        { descriptorKind: "complete_chronological", onSelectRange: (r) => ranges.push(r), series: seriesOf(buckets, granularity), since: "", until: "" },
        work.onRender
      );
      try {
        const mount = work.take();
        // First draw: every bar label and the peak are written once, as before.
        assert.equal(mount.commits, 1);
        assert.equal(mount.countFormats, buckets.length + 1);
        const labelsAtRest = chart.labels();
        assert.ok(labelsAtRest.some((label) => label?.endsWith(" · 0 records")), "the series has zero bars");

        // Hover onto bar 5 from outside, then across to bar 6: one redraw each, and no label is written again.
        await act(async () => chart.bars()[5]!.dispatchEvent(new chart.dom.window.MouseEvent("pointerover", { bubbles: true })));
        await act(async () =>
          chart.bars()[5]!.dispatchEvent(new chart.dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: chart.bars()[6]! }))
        );
        const hover = work.take();
        assert.equal(chart.bars()[6]!.classList.contains("is-hovered"), true);
        assert.equal(chart.bars()[5]!.classList.contains("is-hovered"), false);
        assert.deepEqual(hover, { commits: 2, countFormats: 0, dateFormats: 0 });

        const phases = await brushAcross(chart, work.take, 3, 9);
        // `if (end === pointerDrag.current.end) return;`: moves inside the drag-end bar schedule no update.
        assert.deepEqual(phases.sameBar, { commits: 0, countFormats: 0, dateFormats: 0 });
        assert.deepEqual(phases.sameEnd, { commits: 0, countFormats: 0, dateFormats: 0 });
        // Each new end bar is one redraw. The bar labels are memoized (`barLabels`), so no count is written again;
        // the date parts written are the read-out's two ends alone (two parts per label), at most four per step.
        assert.equal(phases.crossing.commits, 9);
        assert.equal(phases.crossing.countFormats, 0);
        assert.ok(phases.crossing.dateFormats <= 4 * 9, `read-out only, got ${phases.crossing.dateFormats}`);
        // The highlighted span and the live read-out still follow the pointer.
        assert.equal(chart.bars().filter((bar) => bar.classList.contains("is-dragging")).length, 10);
        assert.equal(
          chart.readout(),
          `${bucketLabel(buckets[3]!, granularity, "UTC")} – ${bucketLabel(buckets[12]!, granularity, "UTC")}`
        );
        work.take();

        // Released outside the band: the span recorded by the last move is committed.
        await chart.pointer(chart.band, "pointerup", 100 + buckets.length * 10 + 400);
        assert.deepEqual(ranges.at(-1), barsToRange(buckets.slice(3, 13)));
        assert.equal(chart.readout(), null);
        assert.equal(chart.captured(), null);
        assert.deepEqual(chart.labels(), labelsAtRest, "the bar labels read as before the gesture");
        work.take();
      } finally {
        await chart.close();
      }
    }
  } finally {
    work.restore();
  }
});

test("a backward drag, a cancel and a click after the selection changed keep their behaviour", async () => {
  const work = countWork();
  const buckets = inventedBuckets(30, DAY_MS);
  const ranges: Array<{ since: string; until: string }> = [];
  const props: ChartProps = {
    descriptorKind: "complete_chronological",
    onSelectRange: (r) => ranges.push(r),
    series: seriesOf(buckets, "day"),
    since: "",
    until: "",
  };
  const chart = await mountChart(props, work.onRender);
  try {
    const { band, bars, pointer, xOf } = chart;
    // Backward: from bar 20 down to bar 15, with moves inside bar 15, released inside the band.
    const phases = await brushAcross(chart, work.take, 20, -5);
    assert.equal(phases.crossing.commits, 5);
    assert.equal(phases.crossing.countFormats, 0);
    assert.deepEqual(phases.sameEnd, { commits: 0, countFormats: 0, dateFormats: 0 });
    await pointer(band, "pointerup", xOf(15));
    assert.deepEqual(ranges.at(-1), barsToRange(buckets.slice(15, 21)));

    // Cancel: nothing is committed and the read-out goes away.
    await pointer(bars()[8]!, "pointerdown", xOf(8));
    await pointer(band, "pointermove", xOf(10));
    assert.equal(chart.readout(), `${bucketLabel(buckets[8]!, "day", "UTC")} – ${bucketLabel(buckets[10]!, "day", "UTC")}`);
    await pointer(band, "pointercancel", xOf(10));
    assert.equal(ranges.length, 1);
    assert.equal(chart.readout(), null);
    assert.equal(bars().some((bar) => bar.classList.contains("is-dragging")), false);
    work.take();

    // The selection changes to bar 6 alone. The bar labels are not written again (no new number formatter).
    const selected = barsToRange([buckets[6]!]);
    await chart.draw({ ...props, since: selected.since, until: selected.until });
    const reselect = work.take();
    assert.equal(reselect.countFormats, 0);
    assert.equal(bars()[6]!.classList.contains("is-selected"), true);
    // Keyboard activation (a click with no pointer detail) on the sole selected bar clears it. This needs the
    // bars' `onBarClick` to be the one made with the new selection, not one frozen at the first draw.
    await act(async () => bars()[6]!.dispatchEvent(new chart.dom.window.MouseEvent("click", { bubbles: true, detail: 0 })));
    assert.deepEqual(ranges.at(-1), { since: "", until: "" });
    // A press and release on another bar selects that bar; the click the browser sends after the release is ignored.
    await pointer(bars()[7]!, "pointerdown", xOf(7));
    await pointer(band, "pointerup", xOf(7));
    assert.deepEqual(ranges.at(-1), barsToRange([buckets[7]!]));
    const count = ranges.length;
    await act(async () => bars()[7]!.dispatchEvent(new chart.dom.window.MouseEvent("click", { bubbles: true, detail: 1 })));
    assert.equal(ranges.length, count, "release click must not replace the selected bar");
  } finally {
    await chart.close();
    work.restore();
  }
});

test("bar labels and heights follow the series, the zone and the language, and zero bars stay visible", async () => {
  const buckets = inventedBuckets(14, DAY_MS).map((bucket, i) => ({ ...bucket, count: i === 3 ? 1205 : i === 5 ? 0 : 10 }));
  const props: ChartProps = {
    descriptorKind: "complete_chronological",
    onSelectRange: () => undefined,
    series: seriesOf(buckets, "day"),
    since: "",
    until: "",
  };
  const chart = await mountChart(props, () => undefined);
  try {
    const { bars, dom, draw } = chart;
    const fill = (i: number) => bars()[i]!.querySelector<HTMLElement>(".rr-x-chart__bar-fill")!.style.height;
    const day = (i: number, zone = "UTC") => bucketLabel(buckets[i]!, "day", zone);
    assert.equal(bars()[3]!.getAttribute("aria-label"), `${day(3)} · 1,205 records`);
    assert.equal(bars()[3]!.getAttribute("title"), `${day(3)} · 1,205 records`);
    assert.equal(fill(3), "100%");
    assert.equal(bars()[5]!.getAttribute("aria-label"), `${day(5)} · 0 records`);
    assert.equal(bars()[5]!.classList.contains("is-empty"), true);
    assert.equal(fill(5), "0%");

    await draw(props, "de-DE");
    assert.equal(bars()[3]!.getAttribute("aria-label"), `${day(3)} · 1.205 records`);
    assert.ok(dom.window.document.querySelector(".rr-x-chart__total")!.textContent!.includes("1.205 records"));

    // Back to English, then the zone alone changes.
    await draw(props);
    assert.equal(bars()[3]!.getAttribute("aria-label"), `${day(3)} · 1,205 records`);
    const LA = "America/Los_Angeles";
    await draw({ ...props, timeZone: LA });
    assert.notEqual(day(0, LA), day(0));
    assert.equal(bars()[0]!.getAttribute("aria-label"), `${day(0, LA)} · 10 records`);

    const smaller = buckets.map((bucket, i) => (i === 3 ? { ...bucket, count: 20 } : bucket));
    await draw({ ...props, series: seriesOf(smaller, "day") });
    assert.equal(bars()[3]!.getAttribute("aria-label"), `${day(3)} · 20 records`);
    assert.equal(fill(3), "100%");
    assert.equal(fill(0), "50%");

    // The noninteractive display keeps the same names, as images.
    await draw({ ...props, descriptorKind: "relevance_bounded" });
    assert.equal(dom.window.document.querySelectorAll("button").length, 0);
    assert.equal(bars()[3]!.getAttribute("role"), "img");
    assert.equal(bars()[3]!.getAttribute("aria-label"), `${day(3)} · 1,205 records`);
    assert.equal(bars()[5]!.getAttribute("aria-label"), `${day(5)} · 0 records`);
  } finally {
    await chart.close();
  }
});
