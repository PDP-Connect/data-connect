// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

const RESOLUTION_POLL_MS = 2500;

export function RunResolutionPoller({ runId }: { runId: string }) {
  const router = useRouter();

  useEffect(() => {
    const abort = new AbortController();
    let probing = false;

    async function refreshWhenReachable() {
      if (navigator.onLine) {
        router.refresh();
        return;
      }
      // A local DataConnect server can be reachable without internet. Avoid
      // a router refresh that hard-navigates away when the server is down.
      if (probing) return;
      probing = true;
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(RESOLUTION_POLL_MS)]);
        const response = await fetch(`/_ref/runs/${encodeURIComponent(runId)}`, { cache: "no-store", signal });
        if (response.body) void response.body.cancel().catch(() => undefined);
        if (response.ok && !signal.aborted) router.refresh();
      } catch {
        // Keep the form or browser available until the server is reachable.
      } finally {
        probing = false;
      }
    }

    const id = setInterval(() => { void refreshWhenReachable(); }, RESOLUTION_POLL_MS);
    return () => { abort.abort(); clearInterval(id); };
  }, [router, runId]);

  return null;
}
