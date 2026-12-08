// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A status label: an 8px dot before the words, and the words.
 *   attention  orange: needs you
 *   accent     blue: happening now
 *   danger     red: only a failure that lost something, and removal
 *   none       plain words, no dot
 * No typed "!", no bordered warning box. The dot is decoration: the words carry the state.
 */

import type { ReactNode } from "react";
// The console's test loader compiles this file with classic JSX, so React must be in scope (as in pending-submit.tsx).
// biome-ignore lint/correctness/noUnusedImports: classic JSX in the console test loader
import React from "react";

export type StatusBadgeTone = "attention" | "accent" | "danger" | "none";

export function StatusBadge({
  tone = "none",
  children,
  className,
}: {
  tone?: StatusBadgeTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={className ? `rr-g-state ${className}` : "rr-g-state"} data-tone={tone}>
      {tone === "none" ? null : <span aria-hidden="true" className="rr-g-state__dot" />}
      <span>{children}</span>
    </span>
  );
}
