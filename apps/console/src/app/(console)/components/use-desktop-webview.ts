"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import { isDesktopWebview } from "../settings/desktop-restart.ts";

/** The window's desktop marker can arrive after the first paint; these are the moments it is read again. */
const RECHECK_EVENTS = ["DOMContentLoaded", "load", "pageshow", "focus"] as const;

function subscribe(onChange: () => void) {
  for (const name of RECHECK_EVENTS) window.addEventListener(name, onChange);
  // The marker may land between render and subscribe.
  queueMicrotask(onChange);
  return () => {
    for (const name of RECHECK_EVENTS) window.removeEventListener(name, onChange);
  };
}

/** True inside the desktop window. Reads as true on the server so the first paint shows nothing meant for browsers. */
export function useDesktopWebview(): boolean {
  return useSyncExternalStore(subscribe, isDesktopWebview, () => true);
}
