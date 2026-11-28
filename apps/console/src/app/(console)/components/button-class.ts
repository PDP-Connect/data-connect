// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The two button sizes (GRAMMAR.md 5) for anything drawn as a button that is not an `IcButton`
 * (a link that starts a task, a summary). Regular: 36px, 14px/500. Large: 44px, 15px/600, only
 * for the single filled button of a Task page and the action of a "needs you" row.
 * Width is the label's. One filled button per page; it is never smaller than an outlined one.
 */

import { buttonVariants } from "@pdpp/brand-react";

export function buttonClass({
  filled = false,
  large = false,
  danger = false,
}: { filled?: boolean; large?: boolean; danger?: boolean } = {}): string {
  return buttonVariants({
    size: large ? "lg" : "default",
    variant: danger ? "destructive" : filled ? "default" : "ghost",
  });
}
