"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { STILL_LOADING_DELAY_MS } from "./bounded-loading.tsx";

const MAX_BACKOFF_MS = 30_000;

interface RefreshAttempt {
  readAt: number;
  startedAt: number;
  rejected: boolean;
}

export function useVisibleRouteRefresh(intervalMs: number | null, readAt: number): boolean {
  const router = useRouter();
  const enabled = intervalMs !== null;
  const [pending, startTransition] = useTransition();
  const [visible, setVisible] = useState(false);
  const [unavailableAt, setUnavailableAt] = useState<number | null>(null);
  const attempt = useRef<RefreshAttempt | null>(null);
  const backoff = useRef(0);
  const refreshOnReturn = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const observe = () => {
      const next = document.visibilityState === "visible";
      refreshOnReturn.current = next && attempt.current === null;
      setVisible(next);
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", observe);
    return () => document.removeEventListener("visibilitychange", observe);
  }, [enabled]);

  useEffect(() => {
    const current = attempt.current;
    if (pending) {
      if (!current || !visible || intervalMs === null) return;
      // Match the console's existing threshold for a read taking unusually long.
      const remaining = Math.max(0, STILL_LOADING_DELAY_MS - (Date.now() - current.startedAt));
      const deadline = setTimeout(() => {
        if (document.visibilityState === "visible") setUnavailableAt(current.readAt);
      }, remaining);
      return () => clearTimeout(deadline);
    }
    if (current) {
      attempt.current = null;
      // The router's void return cannot confirm a read. A fresh server render can.
      const failed = current.rejected || readAt === current.readAt;
      setUnavailableAt(failed ? readAt : null);
      const elapsed = Date.now() - current.startedAt;
      backoff.current = Math.min(MAX_BACKOFF_MS, Math.max(elapsed, failed ? STILL_LOADING_DELAY_MS : 0));
    }
    if (!visible || intervalMs === null) return;

    // A run-status event on the existing live channel can replace this polling.
    const delay = refreshOnReturn.current ? 0 : Math.max(intervalMs, backoff.current);
    refreshOnReturn.current = false;
    const tick = setTimeout(() => {
      if (attempt.current || document.visibilityState !== "visible") return;
      const next = { readAt, rejected: false, startedAt: Date.now() };
      attempt.current = next;
      startTransition(async () => {
        try {
          await Promise.resolve(router.refresh());
        } catch {
          next.rejected = true;
        }
      });
    }, delay);
    return () => clearTimeout(tick);
  }, [intervalMs, pending, readAt, router, startTransition, visible]);

  return enabled && unavailableAt === readAt;
}
