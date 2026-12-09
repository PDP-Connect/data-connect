"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createContext, type ReactNode } from "react";

/**
 * Whether the person on this page may change the server's installed connectors (install one again, update one).
 * The server refuses anyone else; the page offers those buttons only to who may press them. False where no page
 * said, so a button the server refuses is never shown by default.
 */
export const MayChangePackages = createContext(false);

export function MayChangePackagesProvider({ children, value }: { children: ReactNode; value: boolean }) {
  return <MayChangePackages.Provider value={value}>{children}</MayChangePackages.Provider>;
}
