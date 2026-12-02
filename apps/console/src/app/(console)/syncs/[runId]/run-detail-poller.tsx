"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { RouteRefreshUnavailable } from "../../components/live-run-status.tsx";
import { useVisibleRouteRefresh } from "../../components/use-visible-route-refresh.ts";

const RUN_DETAIL_POLL_MS = 3000;

export function RunDetailPoller({ children, enabled, readAt }: { children: ReactNode; enabled: boolean; readAt: number }) {
  const unavailable = useVisibleRouteRefresh(enabled ? RUN_DETAIL_POLL_MS : null, readAt);
  return <RouteRefreshUnavailable.Provider value={unavailable}>{children}</RouteRefreshUnavailable.Provider>;
}
