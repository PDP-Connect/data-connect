// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The moments the range section shows, from SAM_MOMENTS: what an assistant says to Sam, what started it, and
// the records it read, drawn from the records named by recordIds. At most two rows are shown, one per service
// first, newest first; the rest are counted.

import { SAM_MOMENTS, type SamMoment, type SamSliceMoment } from "../../../../e2e/scenes/scenes/site-person.ts";
import { connectorIdOf, displayNameOf, type SamRow, samRows } from "./sam-rows.ts";

export type Assistant = "ChatGPT" | "Claude";

/**
 * Which assistant says each moment. The scene does not choose; the page does, and mixes them. The weekly check
 * names Claude: Claude's scheduled tasks can use custom connectors (FACTS F177).
 */
const ASSISTANT_OF: Readonly<Record<string, Assistant>> = {
  "switch-assistants": "Claude",
  "weekly-note": "Claude",
  "what-it-was": "ChatGPT",
  "who-owes": "ChatGPT",
};

/** Why each moment needs DataConnect, in one plain sentence. No stronger than the facts (FACTS F174 to F177). */
const WHY: Readonly<Record<string, string>> = {
  "switch-assistants": "Your ChatGPT history comes with you to Claude.",
  "weekly-note": "Amazon, Uber and Venmo in one note. No single app has all three.",
  "what-it-was": "Your bank shows only \u201CAMZN Mktp\u201D. DataConnect adds what was in each order.",
  "who-owes": "Payments between friends live in Venmo. DataConnect lets your assistant read them.",
};

export interface MomentView {
  /** One sentence under the picture. */
  readonly why: string;
  readonly key: string;
  readonly title: string;
  readonly assistant: Assistant;
  readonly message: string;
  readonly startedBy: SamMoment["startedBy"];
  /** Every service the message read, in order, for the marks. */
  readonly services: readonly { readonly connectorId: string; readonly name: string }[];
  readonly rows: readonly SamRow[];
  /** Records read beyond the rows shown. */
  readonly more: number;
}

const MAX_ROWS = 2;
const newestFirst = (a: SamRow, b: SamRow): number => b.day.localeCompare(a.day);

/** Up to two rows: the newest of each service first, then the newest of the rest; shown newest first. */
function chooseRows(all: readonly SamRow[]): SamRow[] {
  const newest = [...all].sort(newestFirst);
  const picked: SamRow[] = [];
  for (const row of newest) if (!picked.some((p) => p.connectorId === row.connectorId)) picked.push(row);
  for (const row of newest) if (!picked.includes(row)) picked.push(row);
  return picked.slice(0, MAX_ROWS).sort(newestFirst);
}

const isMessage = (moment: SamMoment | SamSliceMoment): moment is SamMoment => moment.key !== "slice";

export async function momentViews(): Promise<MomentView[]> {
  return Promise.all(SAM_MOMENTS.filter(isMessage).map(async (moment) => {
    const assistant = ASSISTANT_OF[moment.key];
    if (!assistant) throw new Error(`No assistant chosen for moment ${moment.key}`);
    const all = await samRows(moment.recordIds);
    const rows = chooseRows(all);
    return {
      assistant,
      key: moment.key,
      message: moment.message,
      more: all.length - rows.length,
      rows,
      services: moment.sources.map((name) => ({ connectorId: connectorIdOf(name), name })),
      startedBy: moment.startedBy,
      title: moment.title,
      why: WHY[moment.key] ?? "",
    };
  }));
}

/** The approval Sam gave: not a message. */
export function sliceView(): { title: string; app: string; sources: { connectorId: string; name: string }[]; since: string } {
  const slice = SAM_MOMENTS.find((moment): moment is SamSliceMoment => moment.key === "slice");
  if (!slice) throw new Error("SAM_MOMENTS has no slice moment");
  return {
    app: slice.app,
    since: new Date(`${slice.since}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" }),
    sources: slice.sources.map((connectorId) => ({ connectorId, name: displayNameOf(connectorId) })),
    title: slice.title,
  };
}
