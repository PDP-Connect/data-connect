// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createEventLoopStallMonitor, type EventLoopStallReport } from "../server/event-loop-stall-monitor.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function testMonitor() {
  let time = 0;
  const reports: EventLoopStallReport[] = [];
  const monitor = createEventLoopStallMonitor(report => reports.push(report), {
    heap: () => ({ used_heap_size: 120, heap_size_limit: 400 }),
    now: () => time,
  });
  return {
    monitor, reports,
    setTime(at: number) { time = at; },
    sampleAt(at: number) { time = at; monitor.sample(); },
  };
}

test("a stall reports clipped GC time, heap, and jobs that were still open across the delay", async () => {
  const { monitor, reports, setTime, sampleAt } = testMonitor();
  setTime(100);
  const interrupted = monitor.beginJob("index maintenance");
  const gate = deferred();
  const waiting = monitor.runJob("connector sync", () => gate.promise);
  setTime(200);
  monitor.beginJob("file cleanup")();
  setTime(1450);
  interrupted();
  sampleAt(1500);
  assert.deepEqual(reports, []);
  // GC entries can arrive after the stall has already been detected.
  monitor.recordGc([
    { startTime: 220, duration: 80 },
    { startTime: 270, duration: 60 },
    { startTime: 1475, duration: 75 },
    { startTime: 1550, duration: 100 },
  ]);
  gate.resolve();
  await waiting;
  sampleAt(1750);
  assert.deepEqual(reports, [{
    delayMs: 1250,
    gcMs: 105,
    heapUsedBytes: 120,
    heapLimitBytes: 400,
    requests: [],
    jobs: ["connector sync", "index maintenance"],
  }]);
});

test("the monitor ignores a one-second delay and writes at most one line per minute", () => {
  const { monitor, reports, sampleAt } = testMonitor();
  sampleAt(1250);
  sampleAt(1500);
  assert.equal(reports.length, 0);
  sampleAt(2900);
  sampleAt(3150);
  assert.equal(reports.length, 1);
  sampleAt(6000);
  sampleAt(6250);
  assert.equal(reports.length, 1);
  sampleAt(64000);
  sampleAt(64250);
  assert.equal(reports.length, 2);
  sampleAt(130000);
  monitor.stop();
  sampleAt(130250);
  assert.equal(reports.length, 2);
});

test("an open HTTP request and one finishing just after the stall show only their registered route patterns", async (t) => {
  const { monitor, reports, setTime, sampleAt } = testMonitor();
  const app = Fastify({ logger: false });
  t.after(async () => {
    monitor.stop();
    await app.close();
  });
  const open = deferred();
  const openStarted = deferred();
  const finishing = deferred();
  const finishingStarted = deferred();
  app.get("/records/:recordId", async () => {
    openStarted.resolve();
    await open.promise;
    return { ok: true };
  });
  app.post("/uploads/:uploadId", async () => {
    finishingStarted.resolve();
    await finishing.promise;
    return { ok: true };
  });
  monitor.watchRequests(app);
  setTime(1);
  const openResponse = app.inject({ url: "/records/private-record?search=private-value" });
  await openStarted.promise;
  setTime(50);
  const finishingResponse = app.inject({ method: "POST", url: "/uploads/private-upload?token=private-token" });
  await finishingStarted.promise;
  setTime(1400);
  finishing.resolve();
  await finishingResponse;
  sampleAt(1550);
  sampleAt(1800);
  open.resolve();
  await openResponse;
  assert.deepEqual(reports.map(({ requests }) => requests), [[
    { method: "GET", route: "/records/:recordId", ageMs: 1549 },
    { method: "POST", route: "/uploads/:uploadId", ageMs: 1350 },
  ]]);
  assert.doesNotMatch(JSON.stringify(reports), /private-/);
});
