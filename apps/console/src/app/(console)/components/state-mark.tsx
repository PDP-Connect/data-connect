// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One way to say state (GRAMMAR.md 6). The markup lives in brand-react's StatusBadge so the
 * console and the shared UI draw the same badge; StateMark keeps the console's existing names.
 *   attention  orange: needs you
 *   accent     blue: happening now
 *   danger     red: only a failure that lost something, and removal
 *   none       plain words, no dot
 */

import type { StatusBadgeTone } from "@pdpp/brand-react/status-badge";
import { StatusBadge } from "@pdpp/brand-react/status-badge";
import type { ReactNode } from "react";

export type StateTone = StatusBadgeTone;

export function StateMark({
  tone = "none",
  children,
  className,
}: {
  tone?: StateTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <StatusBadge className={className} tone={tone}>
      {children}
    </StatusBadge>
  );
}
