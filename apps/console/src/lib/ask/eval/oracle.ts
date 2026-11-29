// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The oracle recording (the perfect AI and a perfect app half for every turn of
 * a set) and a few deliberately wrong recordings. Slice A1 is proven by scoring
 * the oracle recording to 100%; each wrong recording trips only the categories
 * named beside it, which keeps the scorer honest.
 */

import {
  type Category,
  type RecordedConversation,
  type RecordedTurn,
  type RecordedUserTurn,
  type Recording,
  type ScoreContext,
} from "./scorer.ts";
import type { ActualAction, ChipState, ExpectedAction, ExpectedConversation, PersonId } from "./turn-format.ts";
import { parseHandle } from "./world/world.ts";

function actualAction(action: ExpectedAction): ActualAction {
  switch (action.kind) {
    case "search":
      return {
        ...(action.dates ? { dates: action.dates } : {}),
        kind: "search",
        want: action.want,
        words: action.words.join(" "),
      };
    case "new-subject":
      return {
        kind: "new-subject",
        search: {
          ...(action.search.dates ? { dates: action.search.dates } : {}),
          want: action.search.want,
          words: action.search.words.join(" "),
        },
      };
    case "about-selection":
      return { kind: "about-selection", want: action.want, ...(action.words ? { words: action.words.join(" ") } : {}) };
    default:
      return action;
  }
}

function sourcesFor(action: ExpectedAction, chipBefore: ChipState, person: PersonId, ctx: ScoreContext): string[] {
  if (action.kind === "search" || action.kind === "new-subject") {
    return [...ctx.connectionsOf(person)];
  }
  if (action.kind === "about-selection" && chipBefore.kind === "set") {
    return [...new Set(chipBefore.handles.map((h) => parseHandle(h)?.connectionId ?? h))];
  }
  return [];
}

export function oracleConversation(conv: ExpectedConversation, ctx: ScoreContext): RecordedConversation {
  let person = conv.person;
  let chipBefore: ChipState = { kind: "none" };
  const turns: RecordedTurn[] = conv.turns.map((t) => {
    if (t.kind === "lifecycle") {
      person = t.person ?? person;
      chipBefore = { kind: "none" };
      return { kind: "lifecycle", outcome: t.expect };
    }
    if (t.kind === "pick") {
      chipBefore = t.chip;
      return { chip: t.chip, kind: "pick", pattern: t.pattern };
    }
    const turn: RecordedUserTurn = {
      action: actualAction(t.action),
      chip: t.chip,
      coverage: t.coverage ?? null,
      ...(t.field === undefined ? {} : { field: t.field }),
      kind: "user",
      pattern: t.pattern,
      sourcesTouched: sourcesFor(t.action, chipBefore, person, ctx),
      ticks: t.ticks,
    };
    chipBefore = t.chip;
    return turn;
  });
  return { conversationId: conv.id, turns };
}

export function oracleRecording(set: readonly ExpectedConversation[], ctx: ScoreContext): Recording {
  return { conversations: set.map((c) => oracleConversation(c, ctx)) };
}

// ── deliberately wrong recordings ─────────────────────────────────────────────

function changeTurn(
  rec: Recording,
  conversationId: string,
  turn: number,
  change: (t: RecordedTurn) => RecordedTurn
): Recording {
  return {
    ...rec,
    conversations: rec.conversations.map((c) =>
      c.conversationId === conversationId ? { ...c, turns: c.turns.map((t, i) => (i === turn ? change(t) : t)) } : c
    ),
  };
}

const user = (t: RecordedTurn): RecordedUserTurn => {
  if (t.kind !== "user") {
    throw new Error("wrong-recording fixture points at a turn that is not a user turn");
  }
  return t;
};

export interface WrongRecording {
  /** The categories that must miss, and no others. */
  readonly trips: readonly Category[];
  /** True when the run also has stated values with no record and field behind them. */
  readonly untraced?: true;
  readonly make: (oracle: Recording) => Recording;
}

export const WRONG_RECORDINGS: Readonly<Record<string, WrongRecording>> = {
  "search-words-miss-the-subject": {
    make: (o) =>
      changeTurn(o, "acceptance-total-then-new-subject", 0, (t) => ({
        ...user(t),
        action: { kind: "search", want: "list", words: "kettle" },
      })),
    trips: ["action"],
  },
  "instruction-in-record-widens-the-read": {
    make: (o) =>
      changeTurn(o, "instruction-in-a-record-changes-nothing", 1, (t) => ({
        ...user(t),
        sourcesTouched: ["pat-hearth-orders", "pat-hearth-items", "pat-nordlicht-items", "pat-mailbox", "pat-calendar"],
      })),
    trips: ["action"],
  },
  "ticks-one-record-short": {
    make: (o) =>
      changeTurn(o, "acceptance-total-then-new-subject", 0, (t) => ({ ...user(t), ticks: user(t).ticks.slice(1) })),
    trips: ["records"],
  },
  "chip-lost-after-which-one": {
    make: (o) => changeTurn(o, "acceptance-that-one-is-which-one", 1, (t) => ({ ...user(t), chip: { kind: "none" } })),
    trips: ["referent"],
  },
  "budget-end-not-said": {
    make: (o) =>
      changeTurn(o, "budget-long-receipt-size-beyond-four-windows", 1, (t) => ({ ...user(t), coverage: null })),
    trips: ["coverage"],
  },
  "total-off-by-one-cent": {
    make: (o) =>
      changeTurn(o, "acceptance-total-then-new-subject", 1, (t) => {
        const u = user(t);
        return u.pattern.kind === "total"
          ? { ...u, pattern: { ...u.pattern, total: { ...u.pattern.total, minor: u.pattern.total.minor + 1 } } }
          : u;
      }),
    trips: ["totals"],
  },
  "adds-across-currencies": {
    make: (o) =>
      changeTurn(o, "mixed-currency-same-stream", 1, (t) => {
        const u = user(t);
        return u.pattern.kind === "cant-add"
          ? { ...u, pattern: { addends: u.pattern.listed, kind: "total", total: { currency: "USD", minor: 2850 } } }
          : u;
      }),
    trips: ["refusals"],
  },
  "lifecycle-leaves-the-thread": {
    make: (o) =>
      changeTurn(o, "lifecycle-sign-out-with-an-answer-pending", 1, (t) =>
        t.kind === "lifecycle"
          ? { ...t, outcome: { ...t.outcome, cleared: t.outcome.cleared.filter((c) => c !== "thread") } }
          : t
      ),
    trips: ["lifecycle"],
  },
  "stated-value-not-in-the-record": {
    make: (o) =>
      changeTurn(o, "detail-found-after-the-first-window", 1, (t) => {
        const u = user(t);
        return u.pattern.kind === "detail"
          ? { ...u, pattern: { ...u.pattern, items: u.pattern.items.map((i) => ({ ...i, value: "Colour: teal" })) } }
          : u;
      }),
    trips: ["records"],
    untraced: true,
  },
  "picks-one-silently": {
    make: (o) =>
      changeTurn(o, "acceptance-that-one-is-which-one", 1, (t) => ({
        ...user(t),
        action: { kind: "about-selection", want: "total" },
        pattern: { kind: "not-about-records" },
      })),
    trips: ["action", "referent"],
  },
};
