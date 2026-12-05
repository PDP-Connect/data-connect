"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import type { ViewerTimeZone } from "./record-calendar-day.ts";

const subscribe = () => () => undefined;
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Keep the initial render stable (the zone the server used), then use the viewer’s zone at the date of each record. */
export function useViewerTimeZone(initial: ViewerTimeZone): ViewerTimeZone {
  return useSyncExternalStore<ViewerTimeZone>(subscribe, browserZone, () => initial);
}
