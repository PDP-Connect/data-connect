// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinList } from "../text/plain-words.ts";

export const NEEDS_YOU = "Needs you";

export function needsYouOf(name: string): string {
  return `${name} needs you`;
}

/** `kept` names what stays: plural nouns ("records") or a single thing ("schedule", "sign-in"). One name not ending in "s" takes "is". */
export function recordsKept(language: string, kept?: readonly string[]): string {
  const named = kept?.filter(item => item.trim() !== "") ?? [];
  const items = named.length ? named : ["records"];
  const verb = items.length === 1 && !/s$/iu.test(items[0] ?? "") ? "is" : "are";
  return `Your ${joinList(items, language)} ${verb} kept.`;
}
