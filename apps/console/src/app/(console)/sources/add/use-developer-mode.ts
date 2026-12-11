"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import { getDeveloperModeServerSnapshot, getDeveloperModeSnapshot, subscribeToDeveloperMode } from "../../lib/source-setup-development.ts";

export function useDeveloperMode(): boolean {
  return useSyncExternalStore(subscribeToDeveloperMode, getDeveloperModeSnapshot, getDeveloperModeServerSnapshot);
}
