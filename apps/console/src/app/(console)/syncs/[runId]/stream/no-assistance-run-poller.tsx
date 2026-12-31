"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import type { AssistanceEvent } from "../../../lib/ref-client.ts";
import { getCurrentBrowserSurfaceAssistance } from "../../../lib/run-assistance.ts";

const NO_ASSISTANCE_REFRESH_MS = 3000;
const ASSISTANCE_CHECK_MS = 1500;

function timelineEventsFrom(body: unknown): AssistanceEvent[] {
  const candidate = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const { assistance_events, data, events: fallback } = candidate as Record<string, unknown>;
  const events = assistance_events ?? data ?? fallback;
  return Array.isArray(events) ? (events as AssistanceEvent[]) : [];
}

export async function browserSurfaceAssistanceIsReady(runId: string, signal: AbortSignal): Promise<boolean> {
  const response = await fetch(`/_ref/runs/${encodeURIComponent(runId)}/timeline?include_assistance=true`, {
    cache: "no-store",
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    // Release the connection without waiting on a body that may never finish: the caller's retry must not depend on it.
    void response.body?.cancel().catch(() => undefined);
    return false;
  }
  const body = await response.json().catch(() => null);
  return getCurrentBrowserSurfaceAssistance(timelineEventsFrom(body)) !== null;
}

export function NoAssistanceRunPoller({ runId }: { runId: string }) {
  const router = useRouter();

  useEffect(() => {
    const timer = window.setInterval(() => {
      router.refresh();
    }, NO_ASSISTANCE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [router]);

  useEffect(() => {
    const abort = new AbortController();
    let inFlight = false;

    async function checkForBrowserAssistance() {
      if (inFlight) {
        return;
      }
      inFlight = true;
      try {
        if (await browserSurfaceAssistanceIsReady(runId, abort.signal)) {
          window.location.reload();
        }
      } catch {
        // The generic router refresh above still keeps the page moving if this
        // owner-side probe loses a race with navigation or a transient read.
      } finally {
        inFlight = false;
      }
    }

    checkForBrowserAssistance().catch(() => undefined);
    const timer = window.setInterval(() => {
      checkForBrowserAssistance().catch(() => undefined);
    }, ASSISTANCE_CHECK_MS);
    return () => {
      abort.abort();
      window.clearInterval(timer);
    };
  }, [runId]);

  return null;
}
