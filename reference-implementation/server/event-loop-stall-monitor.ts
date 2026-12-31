// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { performance, PerformanceObserver } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import type { FastifyInstance } from "fastify";

const SAMPLE_INTERVAL_MS = 250;
const STALL_THRESHOLD_MS = 1_000;
const REPORT_INTERVAL_MS = 60_000;

type JobName =
  | "approved deletions"
  | "browser lease sweep"
  | "catalog updates"
  | "client event delivery"
  | "connector maintenance"
  | "connector sync"
  | "file cleanup"
  | "history upgrade"
  | "index maintenance"
  | "manifest reconciliation"
  | "record consistency check"
  | "record order repair"
  | "retrieval backfill"
  | "run history backfill"
  | "summary evidence sweep";

type Activity = (
  | { method: string; route: string }
  | { job: JobName }
) & { startedAt: number; endedAt?: number };

type GcSpan = { startTime: number; duration: number };

interface StallSample {
  start: number;
  end: number;
  heapUsedBytes: number;
  heapLimitBytes: number;
  requests: { method: string; route: string; ageMs: number }[];
  jobs: JobName[];
}

export interface EventLoopStallReport extends Omit<StallSample, "start" | "end"> {
  delayMs: number;
  gcMs: number;
}

function gcTimeInSpan(entries: readonly GcSpan[], start: number, end: number): number {
  let measured = 0;
  let coveredUntil = start;
  for (const { startTime, duration } of [...entries].sort((a, b) => a.startTime - b.startTime)) {
    const last = Math.min(startTime + duration, end);
    const first = Math.max(startTime, coveredUntil);
    if (last > first) {
      measured += last - first;
      coveredUntil = last;
    }
  }
  return measured;
}

export function createEventLoopStallMonitor(
  report: (details: EventLoopStallReport) => void,
  {
    now = () => performance.now(),
    heap = getHeapStatistics,
  }: {
    now?: () => number;
    heap?: () => { used_heap_size: number; heap_size_limit: number };
  } = {},
) {
  const active = new Set<Activity>();
  // Several requests can finish in the microtasks after the stall, before the sampling timer runs.
  const finished: Activity[] = [];
  let gc: GcSpan[] = [];
  let lastSample = now();
  let lastReport = -Infinity;
  let pending: StallSample | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let observer: PerformanceObserver | undefined;
  let stopped = false;

  function track(activity: Activity): () => void {
    if (!stopped) active.add(activity);
    return () => {
      if (!active.delete(activity)) return;
      activity.endedAt = now();
      finished.push(activity);
    };
  }

  function beginJob(job: JobName): () => void {
    return track({ job, startedAt: now() });
  }

  async function runJob<T>(job: JobName, run: () => T | Promise<T>): Promise<T> {
    const done = beginJob(job);
    try {
      return await run();
    } finally {
      done();
    }
  }

  function watchRequests(app: FastifyInstance): void {
    app.addHook("onRequest", async (request, reply) => {
      // Only Fastify's registered pattern is safe here. The raw URL can contain addresses and ids.
      const done = track({
        method: request.method,
        route: request.routeOptions.url ?? "(unmatched)",
        startedAt: now(),
      });
      const end = () => {
        reply.raw.off("finish", end);
        reply.raw.off("close", end);
        done();
      };
      reply.raw.once("finish", end);
      reply.raw.once("close", end);
    });
  }

  function recordGc(entries: readonly GcSpan[]): void {
    for (const { startTime, duration } of entries) gc.push({ startTime, duration });
  }

  function sample(): void {
    if (stopped) return;
    const end = now();
    const start = lastSample + SAMPLE_INTERVAL_MS;
    lastSample = end;

    // GC entries can be delivered just after the delayed timer. Wait one sample for their delivery,
    // while keeping the request and job snapshot from the time the main thread became responsive.
    if (pending) {
      const { start: delayedFrom, end: delayedUntil, ...details } = pending;
      pending = undefined;
      lastReport = end;
      try {
        report({
          ...details,
          delayMs: Math.round(delayedUntil - delayedFrom),
          gcMs: Math.round(gcTimeInSpan(gc, delayedFrom, delayedUntil)),
        });
      } catch {
        // A logging failure must not affect request handling.
      }
    }
    if (end - start > STALL_THRESHOLD_MS && end - lastReport >= REPORT_INTERVAL_MS) {
      const requests: StallSample["requests"] = [];
      const jobs = new Set<JobName>();
      const { used_heap_size: heapUsedBytes, heap_size_limit: heapLimitBytes } = heap();
      for (const activity of [...active, ...finished]) {
        const finishedAt = activity.endedAt ?? end;
        if (finishedAt <= start || activity.startedAt >= end) continue;
        if ("job" in activity) {
          jobs.add(activity.job);
        } else {
          requests.push({
            method: activity.method,
            route: activity.route,
            ageMs: Math.round(finishedAt - activity.startedAt),
          });
        }
      }
      pending = { start, end, requests, jobs: [...jobs].sort(), heapUsedBytes, heapLimitBytes };
    }
    finished.length = 0;
    gc = gc.filter(entry => entry.startTime + entry.duration > (pending?.start ?? end));
  }

  function start(): void {
    if (stopped || timer) return;
    lastSample = now();
    observer = new PerformanceObserver(list => recordGc(list.getEntries()));
    observer.observe({ entryTypes: ["gc"] });
    timer = setInterval(() => {
      if (observer) recordGc(observer.takeRecords());
      sample();
    }, SAMPLE_INTERVAL_MS).unref();
  }

  function stop(): void {
    stopped = true;
    clearInterval(timer);
    observer?.disconnect();
    active.clear();
    finished.length = 0;
    gc.length = 0;
    pending = undefined;
  }

  return { beginJob, recordGc, runJob, sample, start, stop, watchRequests };
}
