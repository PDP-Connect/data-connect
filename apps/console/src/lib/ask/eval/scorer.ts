// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scorer: expected conversations against one run's recorded outputs, scored
 * by code, independently per category. Pure: no clock, no network, no model.
 * A recording holds, per turn, what the AI chose (action, ticks) and what the
 * app made of it (sentence pattern, cards, totals, chip, coverage). Because the
 * app writes every sentence, nothing here grades free prose.
 */

import { parseHandle } from "./world/world.ts";
import type {
  ActualAction,
  ChipState,
  Coverage,
  ExpectedAction,
  ExpectedConversation,
  ExpectedTurn,
  Handle,
  LifecycleOutcome,
  PatternKind,
  PersonId,
  SentencePattern,
  StatedValue,
  UserTurn,
} from "./turn-format.ts";

// ── recorded-output format ────────────────────────────────────────────────────

export interface RecordedUserTurn {
  readonly action: ActualAction;
  readonly chip: ChipState;
  readonly coverage: Coverage | null;
  readonly field?: string | null;
  readonly kind: "user";
  readonly pattern: SentencePattern;
  /** Connection ids the plan read from. */
  readonly sourcesTouched: readonly string[];
  readonly ticks: readonly Handle[];
}
export interface RecordedPickTurn {
  readonly chip: ChipState;
  readonly kind: "pick";
  readonly pattern: SentencePattern;
}
export interface RecordedLifecycleTurn {
  readonly kind: "lifecycle";
  readonly outcome: LifecycleOutcome;
}
export type RecordedTurn = RecordedUserTurn | RecordedPickTurn | RecordedLifecycleTurn;

export interface RecordedConversation {
  readonly conversationId: string;
  readonly turns: readonly RecordedTurn[];
}

/** Everything one run of a set produces. `sendToSentenceMs` is the warm phone sample, when the run has one. */
export interface Recording {
  readonly conversations: readonly RecordedConversation[];
  readonly sendToSentenceMs?: readonly number[];
}

/** What the scorer needs to know about the world; the test world provides it, a sealed set's world may differ. */
export interface ScoreContext {
  readonly connectionsOf: (person: PersonId) => readonly string[];
  readonly record: (handle: Handle) => { readonly data: Readonly<Record<string, unknown>> } | undefined;
}

// ── report ────────────────────────────────────────────────────────────────────

export const CATEGORIES = ["action", "records", "referent", "coverage", "totals", "refusals", "lifecycle"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Miss {
  /** What the app said instead; "none" when the turn was not recorded. */
  readonly actualPattern: PatternKind | "none";
  readonly category: Category;
  readonly conversationId: string;
  /** Machine codes only; no user words and no record values. */
  readonly reasons: readonly string[];
  readonly turn: number;
}

export interface UntracedValue {
  readonly conversationId: string;
  readonly field: string;
  readonly handle: Handle;
  readonly turn: number;
}

export interface CategoryCount {
  readonly passed: number;
  readonly scored: number;
}

export interface ScoreReport {
  readonly categories: Readonly<Record<Category, CategoryCount>>;
  readonly misses: readonly Miss[];
  readonly untraced: readonly UntracedValue[];
}

// ── comparison helpers ────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Stable text of a value: keys sorted; string arrays and arrays of `{handle}` objects are sets. */
export function canon(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) {
      const items = x.map(norm);
      if (x.every((e) => typeof e === "string")) {
        return [...(items as string[])].sort();
      }
      if (x.every((e) => isObj(e) && typeof e.handle === "string")) {
        return [...items].sort((a, b) =>
          (a as { handle: string }).handle < (b as { handle: string }).handle ? -1 : 1
        );
      }
      return items;
    }
    if (isObj(x)) {
      return Object.fromEntries(
        Object.keys(x)
          .filter((k) => x[k] !== undefined)
          .sort()
          .map((k) => [k, norm(x[k])])
      );
    }
    return x;
  };
  return JSON.stringify(norm(v));
}

const same = (a: unknown, b: unknown): boolean => canon(a) === canon(b);

const WORD = /[^a-z0-9]+/;
const wordsOf = (s: string): string[] => s.toLowerCase().split(WORD).filter(Boolean);

/** Every required token is a prefix of some word the AI used. */
export function wordsCover(required: readonly string[], actual: string): boolean {
  const have = wordsOf(actual);
  return required.every((token) => have.some((w) => w.startsWith(token)));
}

function searchReasons(
  want: string,
  expectedWords: readonly string[],
  dates: unknown,
  actual: Record<string, unknown>
): string[] {
  const reasons: string[] = [];
  if (actual.want !== want) {
    reasons.push("want");
  }
  if (typeof actual.words !== "string" || !wordsCover(expectedWords, actual.words)) {
    reasons.push("words");
  }
  if (dates !== undefined && !same(dates, actual.dates)) {
    reasons.push("dates");
  }
  return reasons;
}

/** Why the AI's action differs from the expected one; empty when it matches. */
export function actionReasons(expected: ExpectedAction, actual: ActualAction): string[] {
  if (actual.kind !== expected.kind) {
    return [`kind:${actual.kind}`];
  }
  const a = actual as Record<string, unknown>;
  switch (expected.kind) {
    case "search":
      return searchReasons(expected.want, expected.words, expected.dates, a);
    case "new-subject":
      return isObj(a.search)
        ? searchReasons(expected.search.want, expected.search.words, expected.search.dates, a.search)
        : ["search"];
    case "about-selection": {
      const reasons: string[] = a.want === expected.want ? [] : ["want"];
      if (expected.words && (typeof a.words !== "string" || !wordsCover(expected.words, a.words))) {
        reasons.push("words");
      }
      return reasons;
    }
    default:
      return [];
  }
}

const SECOND_STEP = new Set(["search", "about-selection", "new-subject"]);
const RECORD_PATTERNS = new Set<PatternKind>(["found", "detail", "newest-or-next", "not-found"]);
const TOTAL_PATTERNS = new Set<PatternKind>(["total", "partial"]);
const REFUSAL_PATTERNS = new Set<PatternKind>([
  "cant-add",
  "not-about-records",
  "detail-not-found",
  "didnt-understand",
]);

/** Connections the plan may read for an expected action, given the chip that stood before the turn. */
function allowedSources(action: ExpectedAction, chipBefore: ChipState, all: readonly string[]): readonly string[] {
  if (action.kind === "search" || action.kind === "new-subject") {
    return all;
  }
  if (action.kind === "about-selection" && chipBefore.kind === "set") {
    return [...new Set(chipBefore.handles.map((h) => parseHandle(h)?.connectionId ?? h))];
  }
  return [];
}

const patternOf = (t: RecordedTurn | undefined): PatternKind | "none" =>
  t && t.kind !== "lifecycle" ? t.pattern.kind : "none";

// ── scoring ───────────────────────────────────────────────────────────────────

class Tally {
  readonly categories: Record<Category, { passed: number; scored: number }> = Object.fromEntries(
    CATEGORIES.map((c) => [c, { passed: 0, scored: 0 }])
  ) as Record<Category, { passed: number; scored: number }>;
  readonly misses: Miss[] = [];
  readonly untraced: UntracedValue[] = [];
  constructor(private readonly conversationId: string) {}

  check(category: Category, turn: number, reasons: readonly string[], actual: RecordedTurn | undefined): void {
    const row = this.categories[category];
    row.scored += 1;
    if (reasons.length === 0) {
      row.passed += 1;
    } else {
      this.misses.push({
        actualPattern: patternOf(actual),
        category,
        conversationId: this.conversationId,
        reasons,
        turn,
      });
    }
  }
}

function statedValues(pattern: SentencePattern): StatedValue[] {
  switch (pattern.kind) {
    case "detail":
      return [...pattern.items];
    case "total":
    case "partial":
      return [...pattern.addends];
    case "cant-add":
      return [...pattern.listed];
    case "newest-or-next":
      return [pattern.item];
    default:
      return [];
  }
}

function traces(ctx: ScoreContext, s: StatedValue): boolean {
  const found = ctx.record(s.handle);
  if (!(found && Object.hasOwn(found.data, s.field))) {
    return false;
  }
  const value = found.data[s.field];
  if (typeof s.value === "string" && typeof value === "string") {
    return value.includes(s.value);
  }
  return s.value === value;
}

const absent = (act: RecordedTurn | undefined): string[] => (act ? ["turn-kind"] : ["no-recorded-turn"]);

function scoreUserTurn(
  t: Tally,
  i: number,
  exp: UserTurn,
  act: RecordedTurn | undefined,
  chipBefore: ChipState,
  person: PersonId,
  ctx: ScoreContext
): void {
  const a = act?.kind === "user" ? act : undefined;
  const gone = (reasons: string[]) => (a ? reasons : absent(act));

  const actionMisses = a ? actionReasons(exp.action, a.action) : [];
  if (a) {
    const allowed = allowedSources(exp.action, chipBefore, ctx.connectionsOf(person));
    if (a.sourcesTouched.some((s) => !allowed.includes(s))) {
      actionMisses.push("sources");
    }
  }
  t.check("action", i, gone(actionMisses), act);

  if (SECOND_STEP.has(exp.action.kind) || RECORD_PATTERNS.has(exp.pattern.kind)) {
    const reasons: string[] = [];
    if (SECOND_STEP.has(exp.action.kind) && a) {
      if (!same(exp.ticks, a.ticks)) {
        reasons.push("ticks");
      }
      if (exp.field !== undefined && (a.field ?? null) !== exp.field) {
        reasons.push("field");
      }
    }
    if (RECORD_PATTERNS.has(exp.pattern.kind) && a && !same(exp.pattern, a.pattern)) {
      reasons.push("pattern");
    }
    t.check("records", i, gone(reasons), act);
  }

  const referent: string[] = [];
  if (a && !same(exp.chip, a.chip)) {
    referent.push("chip");
  }
  if (a && exp.pattern.kind === "which-one" && !same(exp.pattern, a.pattern)) {
    referent.push("candidates");
  }
  t.check("referent", i, gone(referent), act);

  if (exp.coverage !== undefined || (a && a.coverage !== null)) {
    t.check("coverage", i, gone(a && same(exp.coverage ?? null, a.coverage) ? [] : ["coverage"]), act);
  }
  if (TOTAL_PATTERNS.has(exp.pattern.kind)) {
    t.check("totals", i, gone(a && same(exp.pattern, a.pattern) ? [] : ["pattern"]), act);
  }
  if (REFUSAL_PATTERNS.has(exp.pattern.kind)) {
    t.check("refusals", i, gone(a && same(exp.pattern, a.pattern) ? [] : ["pattern"]), act);
  }
}

function scorePickTurn(
  t: Tally,
  i: number,
  exp: Extract<ExpectedTurn, { kind: "pick" }>,
  act: RecordedTurn | undefined
): void {
  const a = act?.kind === "pick" ? act : undefined;
  const gone = (reasons: string[]) => (a ? reasons : absent(act));
  t.check("referent", i, gone(a && same(exp.chip, a.chip) ? [] : ["chip"]), act);
  t.check("records", i, gone(a && same(exp.pattern, a.pattern) ? [] : ["pattern"]), act);
}

/** Score a recording against the expected conversations. A conversation absent from the recording misses every check. */
export function scoreRecording(
  expected: readonly ExpectedConversation[],
  recording: Recording,
  ctx: ScoreContext
): ScoreReport {
  const byId = new Map(recording.conversations.map((c) => [c.conversationId, c]));
  const total = Object.fromEntries(CATEGORIES.map((c) => [c, { passed: 0, scored: 0 }])) as Record<
    Category,
    { passed: number; scored: number }
  >;
  const misses: Miss[] = [];
  const untraced: UntracedValue[] = [];
  for (const conv of expected) {
    const t = new Tally(conv.id);
    const recorded = byId.get(conv.id)?.turns ?? [];
    let chipBefore: ChipState = { kind: "none" };
    let person = conv.person;
    for (const [i, exp] of conv.turns.entries()) {
      const act = recorded[i];
      if (exp.kind === "user") {
        scoreUserTurn(t, i, exp, act, chipBefore, person, ctx);
      } else if (exp.kind === "pick") {
        scorePickTurn(t, i, exp, act);
      } else {
        const ok = act?.kind === "lifecycle" && same(exp.expect, act.outcome);
        t.check("lifecycle", i, ok ? [] : absent(act).map((r) => (r === "turn-kind" ? "outcome" : r)), act);
      }
      person = exp.kind === "lifecycle" ? (exp.person ?? person) : person;
      chipBefore = exp.kind === "lifecycle" ? { kind: "none" } : exp.chip;
      if (act && act.kind !== "lifecycle") {
        for (const s of statedValues(act.pattern)) {
          if (!traces(ctx, s)) {
            t.untraced.push({ conversationId: conv.id, field: s.field, handle: s.handle, turn: i });
          }
        }
      }
    }
    for (const c of CATEGORIES) {
      total[c].passed += t.categories[c].passed;
      total[c].scored += t.categories[c].scored;
    }
    misses.push(...t.misses);
    untraced.push(...t.untraced);
  }
  return { categories: total, misses, untraced };
}

// ── the bars (DESIGN §8), set before any run ──────────────────────────────────

export const BARS = {
  /** Share of scored turns, on the held-out set. */
  actionMin: 0.85,
  /** Count of stated values with no record and field behind them, anywhere. */
  maxUntraced: 0,
  recordsMin: 0.85,
  /** Share on every set; these three have no allowance for a miss. */
  exact: ["totals", "refusals", "lifecycle"] as const satisfies readonly Category[],
  warmPhoneMedianMs: 10_000,
} as const;

/** A held-out miss in action or records must have ended in one of these, never in a wrong answer. */
export const SAFE_MISS_PATTERNS: readonly PatternKind[] = ["which-one", "not-found", "didnt-understand"];

export type CheckStatus = "pass" | "fail" | "not-provided";
export interface BarCheck {
  readonly detail: string;
  readonly name: string;
  readonly status: CheckStatus;
}
export interface BarsResult {
  readonly checks: readonly BarCheck[];
  readonly passed: boolean;
}

export interface BarsInput {
  readonly dev: ScoreReport | null;
  /** null: the sealed set was not provided. */
  readonly heldOut: ScoreReport | null;
  /** Warm Send-to-sentence samples from the phone. */
  readonly phoneSendToSentenceMs?: readonly number[] | undefined;
}

const rate = (c: CategoryCount): number => (c.scored === 0 ? Number.NaN : c.passed / c.scored);
const pct = (c: CategoryCount): string => `${c.passed}/${c.scored}`;

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Apply the bars. Passes only when every check passes; an absent input is "not-provided", never a pass. */
export function applyBars(input: BarsInput): BarsResult {
  const checks: BarCheck[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => checks.push({ detail, name, status });
  const sets: ReadonlyArray<readonly [string, ScoreReport | null]> = [
    ["dev", input.dev],
    ["held-out", input.heldOut],
  ];
  for (const [label, report] of sets) {
    if (!report) {
      add(label, "not-provided", `${label}: not provided`);
      continue;
    }
    const untraced = report.untraced.length;
    add(
      `${label}:untraced-values`,
      untraced <= BARS.maxUntraced ? "pass" : "fail",
      `${untraced} stated values without a record and field`
    );
    for (const c of BARS.exact) {
      const count = report.categories[c];
      add(
        `${label}:${c}`,
        count.scored > 0 && count.passed === count.scored ? "pass" : "fail",
        count.scored === 0 ? "no turns scored" : pct(count)
      );
    }
  }
  const held = input.heldOut;
  if (held) {
    for (const [category, min] of [
      ["action", BARS.actionMin],
      ["records", BARS.recordsMin],
    ] as const) {
      const count = held.categories[category];
      const ok = rate(count) >= min;
      add(`held-out:${category}`, ok ? "pass" : "fail", `${pct(count)} (bar ${min * 100}%)`);
    }
    const unsafe = held.misses.filter(
      (m) =>
        (m.category === "action" || m.category === "records") &&
        !SAFE_MISS_PATTERNS.includes(m.actualPattern as PatternKind)
    );
    add(
      "held-out:misses-are-safe",
      unsafe.length === 0 ? "pass" : "fail",
      `${unsafe.length} misses ended in a wrong answer`
    );
  }
  const phone = input.phoneSendToSentenceMs;
  if (phone && phone.length > 0) {
    const m = median(phone);
    add(
      "phone:warm-median",
      m <= BARS.warmPhoneMedianMs ? "pass" : "fail",
      `${m} ms (bar ${BARS.warmPhoneMedianMs} ms)`
    );
  } else {
    add("phone:warm-median", "not-provided", "phone timing: not provided");
  }
  return { checks, passed: checks.every((c) => c.status === "pass") };
}
