"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import type { ViewerTimeZone } from "./record-calendar-day.ts";

const subscribe = () => () => undefined;
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Preserve a named server zone; use the browser zone only for an offset fallback. */
export function useViewerTimeZone(initial: ViewerTimeZone): ViewerTimeZone {
  return useSyncExternalStore<ViewerTimeZone>(
    subscribe,
    typeof initial === "string" ? () => initial : browserZone,
    () => initial,
  );
}
