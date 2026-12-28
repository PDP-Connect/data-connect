// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RouteRefreshSchedule } from "./route-refresh-schedule.ts";

test("live, run detail and records use the same route refresh hook", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const live = read("./live-poller.tsx");
  assert.match(live, /useVisibleRouteRefresh\(enabled \? intervalMs : null\)/);
  assert.doesNotMatch(live, /setInterval\(/);
  assert.match(read("../syncs/[runId]/run-detail-poller.tsx"), /useVisibleRouteRefresh\(enabled \? RUN_DETAIL_POLL_MS : null, readAt\)/);
  assert.match(read("../sources/records-page-poller.tsx"), /useVisibleRouteRefresh\(recordsPollIntervalMs\(running\), readAt\)/);
});

test("no overlapping refresh, and slow reads wait three times their duration, capped", () => {
  let now = 0;
  const schedule = new RouteRefreshSchedule(() => now);
  assert.equal(schedule.delay(3000, true, false), 3000);
  assert.ok(schedule.begin(3000, true, 5));
  now = 9000;
  assert.equal(schedule.delay(3000, true, true), null);
  assert.equal(schedule.begin(3000, true, 5), null);
  assert.equal(schedule.remaining(), 0);
  assert.equal(schedule.complete(7), false);
  assert.equal(schedule.delay(3000, true, false), 27000);
  now += 27000;
  assert.ok(schedule.begin(3000, true, 7));
  now += 20000;
  assert.equal(schedule.complete(8), false);
  assert.equal(schedule.delay(3000, true, false), 30000);
});

test("hidden tabs do not start; visible return is immediate unless already reading", () => {
  const schedule = new RouteRefreshSchedule(() => 0);
  schedule.visibilityChanged(false);
  assert.equal(schedule.delay(3000, false, false), null);
  assert.equal(schedule.begin(3000, false, 1), null);
  schedule.visibilityChanged(true);
  assert.equal(schedule.delay(3000, true, false), 0);
  assert.equal(schedule.delay(3000, true, false), 0, "an effect replacement must not lose an unstarted return");
  assert.ok(schedule.begin(3000, true, 1));
  schedule.visibilityChanged(false);
  schedule.visibilityChanged(true);
  assert.equal(schedule.delay(3000, true, true), null);
  assert.equal(schedule.begin(3000, true, 1), null);
  assert.equal(schedule.complete(2), false);
  assert.equal(schedule.delay(3000, true, false), 3000);
});

test("completion at a terminal render stops polling while idle records retain their cadence", () => {
  const schedule = new RouteRefreshSchedule(() => 0);
  assert.ok(schedule.begin(3000, true, 1));
  assert.equal(schedule.complete(2), false);
  assert.equal(schedule.delay(null, true, false), null);
  assert.equal(schedule.begin(null, true, 2), null);
  assert.equal(schedule.delay(30000, true, false), 30000);
});

test("failure backs off; no timestamp does not fabricate a read failure", () => {
  let now = 0;
  const schedule = new RouteRefreshSchedule(() => now);
  assert.ok(schedule.begin(3000, true, 1));
  assert.equal(schedule.complete(1), true);
  assert.equal(schedule.delay(3000, true, false), 8000);
  assert.ok(schedule.begin(3000, true, null));
  now += 100;
  assert.equal(schedule.complete(null), false);
  assert.equal(schedule.delay(3000, true, false), 3000);
  const rejected = schedule.begin(3000, true, null)!;
  rejected.rejected = true;
  assert.equal(schedule.complete(null), true);
  assert.equal(schedule.delay(3000, true, false), 8000);
});

test("a clock that is set back or forward never makes the page wait longer than its limits", () => {
  let now = 100_000;
  const schedule = new RouteRefreshSchedule(() => now);
  assert.ok(schedule.begin(3000, true, 1));
  now = 40_000;
  assert.equal(schedule.remaining(), 8000);
  assert.equal(schedule.complete(2), false);
  assert.equal(schedule.delay(3000, true, false), 3000);
  assert.ok(schedule.begin(3000, true, 2));
  now = 9_000_000;
  assert.equal(schedule.remaining(), 0);
  assert.equal(schedule.complete(3), false);
  assert.equal(schedule.delay(3000, true, false), 30_000);
});
