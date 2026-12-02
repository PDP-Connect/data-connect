"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function useVisibleRouteRefresh(intervalMs: number | null) {
  const router = useRouter();
  useEffect(() => {
    if (intervalMs === null) {
      return;
    }
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      try {
        router.refresh();
      } catch {
        // A transient scheduling error can be retried on the next refresh.
      }
    };
    let interval: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (document.visibilityState === "visible") {
        interval = setInterval(refresh, intervalMs);
      }
    };
    const updateVisibility = () => {
      clearInterval(interval);
      refresh();
      start();
    };
    start();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => {
      document.removeEventListener("visibilitychange", updateVisibility);
      clearInterval(interval);
    };
  }, [intervalMs, router]);
}
