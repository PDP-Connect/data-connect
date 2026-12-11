// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One way to say state (GRAMMAR.md 6): an 8px dot before the words, and the words.
 *   attention  orange: needs you
 *   accent     blue: happening now
 *   danger     red: only a failure that lost something, and removal
 *   none       plain words, no dot
 * No typed "!", no bordered warning box. The dot is decoration: the words carry the state.
 */

import type { ReactNode } from "react";

export type StateTone = "attention" | "accent" | "danger" | "none";

export function StateMark({ tone = "none", children, className }: { tone?: StateTone; children: ReactNode; className?: string }) {
  return (
    <span className={className ? `rr-g-state ${className}` : "rr-g-state"} data-tone={tone}>
      {tone === "none" ? null : <span aria-hidden="true" className="rr-g-state__dot" />}
      <span>{children}</span>
    </span>
  );
}
