"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createContext, type ReactNode, useContext } from "react";

export const RouteRefreshUnavailable = createContext(false);

export function LiveRunStatus({ active = true, children }: { active?: boolean; children: ReactNode }) {
  const unavailable = useContext(RouteRefreshUnavailable);
  return active && unavailable ? <span role="status">Status not available.</span> : children;
}
