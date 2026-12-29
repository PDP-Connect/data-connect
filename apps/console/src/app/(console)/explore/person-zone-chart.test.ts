// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { barsToRange, bucketLabel, rangeToSelectedBars } from "@pdpp/operator-ui/explore/over-time-chart";
import { mapBucketsResponseToSeries } from "@pdpp/operator-ui/explore/over-time-chart-bucket-mapping";
import { zoneName } from "../history/day-cut.ts";
import { orderRecordsByDay } from "./record-calendar-day.ts";
import { activeRangeKey, sinceForRange } from "./explore-control-state.ts";
import { customRangeInputs, dateChipLabel, resolveCustomRange } from "./explore-date.ts";

// A record saved at 23:30 on 4 Dec in Los Angeles is already 5 Dec in UTC. The date chip,
// the bars of the over-time chart and the bucket the server counts it in must all call it
// 4 Dec. These tests run with the server in UTC (see run-test), the case that showed it.
const LA = "America/Los_Angeles";
const RECORD = Date.parse("2026-12-05T07:30:00Z"); // 23:30 on 4\u00a0Dec in Los Angeles
const NOW = RECORD;

test("'Today' at 23:30 on 4\u00a0Dec in Los Angeles starts at that day's own midnight", () => {
  assert.equal(sinceForRange("today", NOW, LA), "2026-12-04T08:00:00.000Z");
  assert.equal(sinceForRange("7d", NOW, LA), "2026-11-28T08:00:00.000Z");
  // The same instant read in UTC is a different day.
  assert.equal(sinceForRange("today", NOW, "UTC"), "2026-12-05T00:00:00.000Z");
});

test("the date chip reads 'Today' for that window, and counts the 23:30 record inside it", () => {
  const since = sinceForRange("today", NOW, LA);
  assert.equal(dateChipLabel(since, "", NOW, LA, "en-US"), "Today");
  assert.equal(activeRangeKey({ since, until: "" }, NOW, LA), "today");
  assert.ok(RECORD >= Date.parse(since));
});

test("a picked day in Los Angeles is that Los Angeles day, and the chip names it 'Dec\u00a04'", () => {
  const { since, until } = resolveCustomRange("2026-12-04", "2026-12-04", LA);
  assert.equal(since, "2026-12-04T08:00:00.000Z");
  assert.equal(until, "2026-12-05T08:00:00.000Z");
  assert.ok(RECORD >= Date.parse(since) && RECORD < Date.parse(until));
  assert.equal(dateChipLabel(since, until, NOW, LA, "en-US"), "Dec\u00a04");
  assert.deepEqual(customRangeInputs(since, until, LA), { from: "2026-12-04", to: "2026-12-04" });
});

test("the server's Los Angeles bucket for that record is the 4\u00a0Dec bar, selected by the 4\u00a0Dec chip", () => {
  const series = mapBucketsResponseToSeries(
    {
      buckets: [{ count: 1, end: "2026-12-05T08:00:00.000Z", start: "2026-12-04T08:00:00.000Z" }],
      extent: { count: 1, end: "2026-12-05T07:30:00.000Z", start: "2026-12-05T07:30:00.000Z" },
      granularity: "day",
      object: "explore_record_buckets",
      time_zone: LA,
    },
    false
  );
  const [bar] = series.buckets;
  assert.ok(bar);
  assert.equal(bar.key, "2026-12-04");
  assert.match(bucketLabel(bar, "day", LA), /Dec.*4|4.*Dec/);
  const { since, until } = resolveCustomRange("2026-12-04", "2026-12-04", LA);
  assert.deepEqual([...rangeToSelectedBars(since, until, series.buckets, LA)], [0]);
  // Brushing that bar produces the same window the chip shows.
  assert.deepEqual(barsToRange([bar]), { since, until });
});

test("the viewer's zone reaches the bucket request, so the chart and the chip cut the day alike", () => {
  assert.equal(zoneName(LA), LA);
  assert.equal(zoneName(-480), "Etc/GMT+8");
  assert.equal(zoneName(330), "+05:30");
  assert.equal(zoneName(-210), "-03:30");
  assert.equal(zoneName(0), "UTC");
  const canvas = readFileSync(new URL("./explore-canvas.tsx", import.meta.url), "utf8");
  assert.match(canvas, /bucketRequest[\s\S]{0,200}timeZone/);
  assert.match(canvas, /<OverTimeChart[\s\S]{0,800}timeZone=\{timeZone\}/);
  const action = readFileSync(new URL("./actions.ts", import.meta.url), "utf8");
  assert.match(action, /timeZone: req\.timeZone/);
});

test("the written day follows its local 23:30 under the same heading in either direction", () => {
  for (const zone of ["UTC", "America/Chicago", "Asia/Tokyo", "+05:30", "Etc/GMT+6", 330] as const) {
    const day = "2026-03-08";
    const { until } = resolveCustomRange(day, day, zoneName(zone));
    const late = new Date(Date.parse(until) - 1_800_000).toISOString();
    const entries = [day, until, late].map(displayAt => ({ displayAt }));
    for (const direction of ["newest", "soonest"] as const) {
      const rows = orderRecordsByDay(entries, zone, direction);
      assert.deepEqual(rows.filter(row => row.day === day).map(row => row.entry.displayAt), [late, day]);
      assert.equal(rows.find(row => row.entry.displayAt === until)?.day, "2026-03-09");
    }
  }
});
