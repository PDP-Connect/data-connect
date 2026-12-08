// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinList } from "../text/plain-words.ts";

export const NEEDS_YOU = "Needs you";

export function needsYouOf(name: string): string {
  return `${name} needs you`;
}

export function recordsKept(language: string, kept?: readonly string[]): string {
  return `Your ${kept?.length ? joinList(kept, language) : "records"} are kept.`;
}
