// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The moments the opening shows, from SAM_MOMENTS: what an assistant says to Sam, what started it, and the
// records it read, drawn from the records named by recordIds. Each row is the app's own row for a record.
// By default a moment shows the newest record of each service first, up to its limit, newest first; a moment
// that names its `show` records shows exactly those.

import { SAM_MOMENTS, type SamMoment, type SamSliceMoment } from "../../../../e2e/scenes/scenes/site-person.ts";
import type { StageMoment } from "./life.ts";
import { connectorIdOf, displayNameOf, type SamRow, samRows } from "./sam-rows.ts";

export type Assistant = "ChatGPT" | "Claude";

/** Which assistant says each moment. The scene does not choose; the page does, and mixes them. */
const ASSISTANT_OF: Readonly<Record<string, Assistant>> = {
  friends: "Claude",
  paid: "ChatGPT",
  play: "ChatGPT",
  "switch-assistants": "Claude",
  "what-it-was": "ChatGPT",
  "your-year": "Claude",
};

/**
 * The stage's own key and tab for each moment. Every card on the stage is one of these, drawn from the practice person's records.
 *
 * Two answers wait for the day their data sources join the practice person's account and are offered; none is written into the page by hand:
 * - Not shown until Oura and DoorDash are in the practice person's account and offered: asked "Why am I so tired lately?", answered
 *   "You sleep 52 minutes less on nights you order dinner after 10. That has happened nine times since September." (tab Health, from Sam
 *   asking ChatGPT, with Oura and DoorDash as its sources.)
 * - Not shown until Claude Code and GitHub are in the practice person's account and offered: asked "Where did I leave off yesterday?",
 *   answered "In Claude Code you got the importer passing, except dates. The failing test is parse_iso_week, and your open pull request
 *   still needs it." (tab Code, from Sam asking Codex, with Claude Code and GitHub as its sources.)
 */
const STAGE_OF: Readonly<Record<string, { readonly key: string; readonly tab: string }>> = {
  friends: { key: "friends", tab: "Friends" },
  paid: { key: "work", tab: "Work" },
  play: { key: "play", tab: "Play" },
  "switch-assistants": { key: "memory", tab: "Memory" },
  "what-it-was": { key: "money", tab: "Money" },
  "your-year": { key: "year", tab: "Your year" },
};

export interface MomentView {
  readonly key: string;
  readonly title: string;
  readonly ask?: string;
  readonly assistant: Assistant;
  readonly message: string;
  readonly startedBy: SamMoment["startedBy"];
  /** Every service the message read, in order, for the marks. */
  readonly services: readonly { readonly connectorId: string; readonly name: string }[];
  readonly rows: readonly SamRow[];
  /** Counts the card shows as figures. */
  readonly stats: readonly { readonly figure: string; readonly unit: string; readonly connectorId: string; readonly name: string }[];
  /** Records read beyond the rows shown. */
  readonly more: number;
}

const MAX_ROWS = 2;
/** Moments that show three rows by default. */
const THREE_ROWS = new Set(["friends", "play", "paid"]);
const newestFirst = (a: SamRow, b: SamRow): number => b.day.localeCompare(a.day);

/** Up to `limit` rows: the newest of each service first, then the newest of the rest; shown newest first. */
function chooseRows(all: readonly SamRow[], limit: number): SamRow[] {
  const newest = [...all].sort(newestFirst);
  const picked: SamRow[] = [];
  for (const row of newest) if (!picked.some((p) => p.connectorId === row.connectorId)) picked.push(row);
  for (const row of newest) if (!picked.includes(row)) picked.push(row);
  return picked.slice(0, limit).sort(newestFirst);
}

const isMessage = (moment: SamMoment | SamSliceMoment): moment is SamMoment => moment.key !== "slice";

export async function momentViews(): Promise<MomentView[]> {
  return Promise.all(SAM_MOMENTS.filter(isMessage).map(async (moment) => {
    const assistant = ASSISTANT_OF[moment.key];
    if (!assistant) throw new Error(`No assistant chosen for moment ${moment.key}`);
    // A moment that names its rows shows exactly those, in its order; one that names none shows the usual choice.
    const rows = moment.show
      ? await samRows(moment.show)
      : chooseRows(await samRows(moment.recordIds), THREE_ROWS.has(moment.key) ? 3 : MAX_ROWS);
    return {
      ask: moment.ask,
      assistant,
      key: moment.key,
      message: moment.message,
      more: moment.recordIds.length - rows.length,
      rows,
      services: moment.sources.map((name) => ({ connectorId: connectorIdOf(name), name })),
      startedBy: moment.startedBy,
      stats: (moment.stats ?? []).map((stat) => ({ connectorId: stat.connector, figure: stat.figure, name: displayNameOf(stat.connector), unit: stat.unit })),
      title: moment.title,
    };
  }));
}

/** A moment from Sam's records, in the stage's shape: the app's rows, each with its amount (as the app writes it) and date, either of which may be empty. */
function stageMoment(view: MomentView): StageMoment {
  const stage = STAGE_OF[view.key];
  if (!stage) throw new Error(`No tab chosen for moment ${view.key}`);
  return {
    ask: view.ask,
    key: stage.key,
    message: view.message,
    rows: view.rows.length > 0 ? view.rows.map((row) => ({ id: row.connectorId, source: row.source, text: row.name, when: [row.amount, row.date].filter(Boolean).join(" · ") })) : undefined,
    sources: view.services.map((service) => ({ id: service.connectorId, name: service.name })),
    stats: view.stats.length > 0 ? view.stats.map((stat) => ({ figure: stat.figure, source: { id: stat.connectorId, name: stat.name }, unit: stat.unit })) : undefined,
    tab: stage.tab,
    who: view.startedBy === "an-hour-before-dinner" ? `${view.assistant}, an hour before dinner` : `Sam asked ${view.assistant}`,
  };
}

/** The six cards of the opening, in the stage's shape, all drawn from Sam's records. */
export async function stageMoments(): Promise<StageMoment[]> {
  return (await momentViews()).map(stageMoment);
}

/** The approval Sam gave: not a message. */
export function sliceView(): { title: string; app: string; sources: { connectorId: string; name: string }[]; since: string; types: readonly string[] } {
  const slice = SAM_MOMENTS.find((moment): moment is SamSliceMoment => moment.key === "slice");
  if (!slice) throw new Error("SAM_MOMENTS has no slice moment");
  return {
    app: slice.app,
    since: new Date(`${slice.since}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" }),
    sources: slice.sources.map((connectorId) => ({ connectorId, name: displayNameOf(connectorId) })),
    title: slice.title,
    types: slice.types,
  };
}
