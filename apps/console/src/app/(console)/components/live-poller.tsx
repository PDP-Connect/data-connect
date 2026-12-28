"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useVisibleRouteRefresh } from "./use-visible-route-refresh.ts";

/**
 * Shared refresh-poller for dashboard server components. When `enabled`,
 * calls `router.refresh()` after the prior route update settles so server-rendered state
 * (running runs, latest progress, pending interactions) updates without
 * a manual reload. The scheduled refresh clears automatically when the poller is
 * disabled or unmounted.
 *
 * Callers set `enabled` from rendered state (e.g. any run is non-terminal
 * or has a pending interaction). Passing `enabled=false` makes the
 * component a no-op so it can be rendered unconditionally.
 */
export function LivePoller({ enabled, intervalMs = 3000 }: { enabled: boolean; intervalMs?: number }) {
  useVisibleRouteRefresh(enabled ? intervalMs : null);

  return null;
}
