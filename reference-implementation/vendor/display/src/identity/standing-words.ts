// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinList } from "../text/plain-words.ts";

export const NEEDS_YOU = "Needs you";

export function needsYouOf(name: string): string {
  return `${name} needs you`;
}

type KeptThing = "records" | "schedule" | "sign-in";
const KEPT_NUMBER = { records: "are", schedule: "is", "sign-in": "is" } as const satisfies Record<KeptThing, "is" | "are">;

/** The kept items are the three things named by the standing promise. */
export function recordsKept(language: string, kept?: readonly KeptThing[]): string {
  const items: readonly KeptThing[] = kept?.length ? kept : ["records"];
  const [first] = items;
  const verb = items.length === 1 && first !== undefined ? KEPT_NUMBER[first] : "are";
  return `Your ${joinList(items, language)} ${verb} kept.`;
}

/** A removed data source that cannot be set up again as it was: the kept-records promise, said for it. */
export function needsNewSetup(name: string): string {
  return `${name} needs a new setup. Your old records stay where they are.`;
}
