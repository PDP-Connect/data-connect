"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";

import { RouteRefreshSchedule } from "./route-refresh-schedule.ts";

function readVisible(): boolean {
  return document.visibilityState === "visible";
}

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

export function useVisibleRouteRefresh(intervalMs: number | null, readAt: number | null = null): boolean {
  const router = useRouter();
  const enabled = intervalMs !== null;
  const [pending, startTransition] = useTransition();
  const visible = useSyncExternalStore(subscribeVisibility, readVisible, () => false);
  const [unavailableAt, setUnavailableAt] = useState<number | null>(null);
  const schedule = useRef<RouteRefreshSchedule | null>(null);
  if (!schedule.current) schedule.current = new RouteRefreshSchedule();
  const clock = schedule.current;

  useEffect(() => {
    if (!enabled) return;
    const observe = () => {
      clock.visibilityChanged(readVisible());
    };
    document.addEventListener("visibilitychange", observe);
    return () => document.removeEventListener("visibilitychange", observe);
  }, [clock, enabled]);

  useEffect(() => {
    const current = clock.attempt;
    if (pending) {
      if (!current || !visible || intervalMs === null) return;
      const remaining = clock.remaining();
      const deadline = setTimeout(() => {
        if (document.visibilityState === "visible") setUnavailableAt(current.readAt);
      }, remaining);
      return () => clearTimeout(deadline);
    }
    const failed = clock.complete(readAt);
    if (failed !== null) setUnavailableAt(failed ? readAt : null);

    // A run-status event on the existing live channel can replace this polling.
    const delay = clock.delay(intervalMs, visible, pending);
    if (delay === null) return;
    const tick = setTimeout(() => {
      const next = clock.begin(intervalMs, readVisible(), readAt);
      if (!next) return;
      startTransition(async () => {
        try {
          await Promise.resolve(router.refresh());
        } catch {
          next.rejected = true;
        }
      });
    }, delay);
    return () => clearTimeout(tick);
  }, [clock, intervalMs, pending, readAt, router, startTransition, visible]);

  return enabled && readAt !== null && unavailableAt === readAt;
}
