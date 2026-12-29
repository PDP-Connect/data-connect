// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonDateProvider } from "../history/person-date-context.tsx";
import { dateChipLabel } from "./explore-date.ts";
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
