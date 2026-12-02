"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useVisibleRouteRefresh } from "../../components/use-visible-route-refresh.ts";

const RUN_DETAIL_POLL_MS = 3000;

export function RunDetailPoller({ enabled }: { enabled: boolean }) {
  useVisibleRouteRefresh(enabled ? RUN_DETAIL_POLL_MS : null);
  return null;
}
