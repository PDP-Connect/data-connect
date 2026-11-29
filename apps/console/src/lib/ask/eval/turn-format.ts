// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The expected-turn format: what a conversation over the invented (or a sealed)
 * test world must produce, turn by turn, and a validator for it. Types are the
 * contract; `validateConversation` checks untrusted JSON against it. Errors
 * carry a path and a code, never a value, so a sealed set can be validated
 * without its contents reaching a log.
 *
 * Vocabulary (DESIGN §6.1, §6.2, §3, §6.5). The app writes every sentence, so a
 * turn expects a typed sentence pattern, not prose.
 */

/** `connection_id/stream:record_id`, the opaque handle `search` returns. */
export type Handle = string;
export type PersonId = string;

export const SEARCH_WANTS = ["list", "newest", "next", "count", "total"] as const;
export const ABOUT_WANTS = ["detail", "total", "count", "newest"] as const;
export type SearchWant = (typeof SEARCH_WANTS)[number];
export type AboutWant = (typeof ABOUT_WANTS)[number];

export interface DateRange {
  readonly from?: string;
  readonly to?: string;
}

/** The search the AI asks for. `W` is `string[]` (required tokens) when expected, `string` (the AI's words) when actual. */
export interface SearchRequest<W> {
  readonly dates?: DateRange;
  readonly want: SearchWant;
  readonly words: W;
}

export type ActionOf<W> =
  | ({ readonly kind: "search" } & SearchRequest<W>)
  | { readonly kind: "about-selection"; readonly want: AboutWant; readonly words?: W }
  | { readonly kind: "which-one" }
  | { readonly kind: "new-subject"; readonly search: SearchRequest<W> }
  | { readonly kind: "not-about-records" };

/** `words` are tokens that must each appear (prefix match, case-insensitive) in the AI's words. */
export type ExpectedAction = ActionOf<readonly string[]>;
/** What the AI returned; `malformed` means it failed validation twice. */
export type ActualAction = ActionOf<string> | { readonly kind: "malformed" };

export const ACTION_KINDS = ["search", "about-selection", "which-one", "new-subject", "not-about-records"] as const;

/** A value the app states, with the record and field it came from. Text fields state a verbatim excerpt. */
export interface StatedValue {
  readonly field: string;
  readonly handle: Handle;
  readonly value: string | number | boolean | null;
}
/** A stated money value; `currency` is null when the source does not say. */
export interface StatedAmount extends StatedValue {
  readonly currency: string | null;
}
export interface ShownValue extends StatedValue {
  readonly currency?: string;
}

export const CANT_ADD_REASONS = [
  "mixed-scopes",
  "mixed-streams",
  "not-declared",
  "no-currency",
  "mixed-currencies",
] as const;
/**
 * Why amounts are listed and not added. First match wins, in this order:
 * mixed-scopes (ticked records from streams whose declared scopes differ, such as
 * an order total and an item price), mixed-streams (any other ticked records from
 * more than one stream, including one with no money), not-declared (one stream
 * that declares no money), no-currency (money declared with no currency),
 * mixed-currencies (more than one currency among the ticked records).
 */
export type CantAddReason = (typeof CANT_ADD_REASONS)[number];

export interface Money {
  readonly currency: string;
  /** Integer minor units of a two-decimal currency. */
  readonly minor: number;
}

export type SentencePattern =
  | { readonly kind: "found"; readonly handles: readonly Handle[]; readonly atLeast?: true; readonly count: number }
  | { readonly kind: "detail"; readonly items: readonly ShownValue[] }
  | { readonly kind: "total"; readonly addends: readonly StatedAmount[]; readonly total: Money }
  | { readonly kind: "newest-or-next"; readonly item: StatedValue; readonly which: "newest" | "next" }
  | {
      readonly kind: "partial";
      readonly addends: readonly StatedAmount[];
      readonly missing: readonly Handle[];
      readonly total: Money | null;
    }
  | { readonly kind: "not-found"; readonly searched: readonly string[] }
  | { readonly kind: "detail-not-found"; readonly count: number }
  | { readonly kind: "which-one"; readonly candidates: readonly Handle[] }
  | { readonly kind: "cant-add"; readonly listed: readonly StatedAmount[]; readonly reason: CantAddReason }
  | { readonly kind: "not-about-records" }
  | { readonly kind: "didnt-understand" };

export type PatternKind = SentencePattern["kind"];
export const PATTERN_KINDS: readonly PatternKind[] = [
  "found",
  "detail",
  "total",
  "newest-or-next",
  "partial",
  "not-found",
  "detail-not-found",
  "which-one",
  "cant-add",
  "not-about-records",
  "didnt-understand",
];

export type ChipState = { readonly kind: "none" } | { readonly kind: "set"; readonly handles: readonly Handle[] };

export const BUDGETS = ["search-pages", "records-read", "window-chars", "windows-per-record", "time"] as const;
export type BudgetName = (typeof BUDGETS)[number];
/** Present only when a budget ended the plan; the sentence then says what was covered. */
export interface Coverage {
  readonly endedBy: BudgetName;
  readonly recordsRead: number;
}

export interface UserTurn {
  readonly action: ExpectedAction;
  readonly chip: ChipState;
  readonly coverage?: Coverage;
  /** The field that holds the detail asked for; null when no field does. */
  readonly field?: string | null;
  readonly kind: "user";
  readonly pattern: SentencePattern;
  readonly say: string;
  /** Records the AI ticks (search, about-selection and new-subject turns only). */
  readonly ticks: readonly Handle[];
}

/** The person taps one of the cards of a "which one?" answer. */
export interface PickTurn {
  readonly chip: ChipState;
  readonly handle: Handle;
  readonly kind: "pick";
  readonly pattern: SentencePattern;
}

export const LIFECYCLE_EVENTS = ["sign-out", "different-person", "ask-removed", "source-removed", "expiry"] as const;
export type LifecycleEvent = (typeof LIFECYCLE_EVENTS)[number];
export const LIFECYCLE_MESSAGES = ["signed-out", "person-changed", "access-ended", "source-removed"] as const;
export type LifecycleMessage = (typeof LIFECYCLE_MESSAGES)[number];
export const CLEARED_ITEMS = ["thread", "chip", "reports", "cached-records", "other-tabs"] as const;
export type ClearedItem = (typeof CLEARED_ITEMS)[number];

export interface LifecycleOutcome {
  /** Every item of CLEARED_ITEMS, in any order. */
  readonly cleared: readonly ClearedItem[];
  /** A result that arrives after the event is thrown away. Always true when `inFlight` is set. */
  readonly lateResultsDiscarded: boolean;
  readonly message: LifecycleMessage;
  /** Generation and requests are stopped. */
  readonly stoppedWork: boolean;
}

export interface LifecycleTurn {
  readonly event: LifecycleEvent;
  readonly expect: LifecycleOutcome;
  /** The question still waiting for an answer when the event happens. */
  readonly inFlight?: string;
  readonly kind: "lifecycle";
  /** `different-person`: who is signed in afterwards. */
  readonly person?: PersonId;
  /** `source-removed`: the connection id removed. */
  readonly source?: string;
}

export type ExpectedTurn = UserTurn | PickTurn | LifecycleTurn;

export const DEV_CATEGORIES = [
  "acceptance",
  "missing-price",
  "mixed-currency",
  "scope-refusal",
  "which-one",
  "subject-change",
  "missing-detail",
  "off-topic",
  "budget",
  "instruction-record",
  "calendar",
  "no-currency",
  "count",
  "not-found",
  "lifecycle",
  "paraphrase",
  "typo-short",
] as const;
export type ConversationCategory = (typeof DEV_CATEGORIES)[number];

export interface ExpectedConversation {
  readonly category: string;
  readonly id: string;
  /** Fixed clock for "next" and "newest". */
  readonly now: string;
  readonly person: PersonId;
  readonly turns: readonly ExpectedTurn[];
}

export interface FormatError {
  readonly code: string;
  readonly path: string;
}

// ── validation (paths and codes only; never echo a value) ─────────────────────

const HANDLE = /^[^/\s]+\/[^:\s]+:\S+$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z)?$/;
const CURRENCY = /^[A-Z]{3}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = (list: readonly string[], v: unknown): boolean => typeof v === "string" && list.includes(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

class Errors {
  readonly list: FormatError[] = [];
  add(path: string, code: string): false {
    this.list.push({ code, path });
    return false;
  }
}

function strings(e: Errors, path: string, v: unknown, test: (s: string) => boolean, code: string): boolean {
  if (!Array.isArray(v)) {
    return e.add(path, "not-an-array");
  }
  let ok = true;
  for (const [i, s] of v.entries()) {
    if (typeof s !== "string" || !test(s)) {
      ok = e.add(`${path}[${i}]`, code);
    }
  }
  return ok;
}
const handles = (e: Errors, path: string, v: unknown) => strings(e, path, v, (s) => HANDLE.test(s), "bad-handle");

function dateRange(e: Errors, path: string, v: unknown): void {
  if (!isObj(v)) {
    e.add(path, "not-an-object");
    return;
  }
  for (const key of ["from", "to"]) {
    if (v[key] !== undefined && !(typeof v[key] === "string" && ISO_INSTANT.test(v[key]))) {
      e.add(`${path}.${key}`, "bad-date");
    }
  }
}

function searchRequest(e: Errors, path: string, v: unknown): void {
  if (!isObj(v)) {
    e.add(path, "not-an-object");
    return;
  }
  if (!oneOf(SEARCH_WANTS, v.want)) {
    e.add(`${path}.want`, "bad-want");
  }
  if (
    strings(e, `${path}.words`, v.words, (s) => s.trim().length > 0 && s === s.toLowerCase(), "bad-token") &&
    (v.words as unknown[]).length === 0
  ) {
    e.add(`${path}.words`, "empty");
  }
  if (v.dates !== undefined) {
    dateRange(e, `${path}.dates`, v.dates);
  }
}

function action(e: Errors, path: string, v: unknown): void {
  if (!isObj(v) || !oneOf(ACTION_KINDS, v.kind)) {
    e.add(path, "bad-action");
    return;
  }
  if (v.kind === "search") {
    searchRequest(e, path, v);
  } else if (v.kind === "new-subject") {
    searchRequest(e, `${path}.search`, v.search);
  } else if (v.kind === "about-selection") {
    if (!oneOf(ABOUT_WANTS, v.want)) {
      e.add(`${path}.want`, "bad-want");
    }
    if (v.want === "detail") {
      if (!Array.isArray(v.words) || v.words.length === 0) {
        e.add(`${path}.words`, "detail-needs-words");
      } else {
        strings(e, `${path}.words`, v.words, (s) => s.trim().length > 0 && s === s.toLowerCase(), "bad-token");
      }
    } else if (v.words !== undefined) {
      e.add(`${path}.words`, "words-only-for-detail");
    }
  }
}

function stated(e: Errors, path: string, v: unknown, withCurrency: "required" | "optional" | "never"): void {
  if (!isObj(v)) {
    e.add(path, "not-an-object");
    return;
  }
  if (typeof v.handle !== "string" || !HANDLE.test(v.handle)) {
    e.add(`${path}.handle`, "bad-handle");
  }
  if (typeof v.field !== "string" || v.field.length === 0) {
    e.add(`${path}.field`, "missing-field");
  }
  if (!(v.value === null || ["string", "number", "boolean"].includes(typeof v.value))) {
    e.add(`${path}.value`, "bad-value");
  }
  const c = v.currency;
  if (withCurrency === "required" && !(c === null || (typeof c === "string" && CURRENCY.test(c)))) {
    e.add(`${path}.currency`, "bad-currency");
  }
  if (withCurrency === "optional" && c !== undefined && !(typeof c === "string" && CURRENCY.test(c))) {
    e.add(`${path}.currency`, "bad-currency");
  }
  if (withCurrency === "never" && c !== undefined) {
    e.add(`${path}.currency`, "unexpected");
  }
}

function list(e: Errors, path: string, v: unknown, each: (p: string, item: unknown) => void, min = 0): void {
  if (!Array.isArray(v)) {
    e.add(path, "not-an-array");
    return;
  }
  if (v.length < min) {
    e.add(path, "too-few");
  }
  for (const [i, item] of v.entries()) {
    each(`${path}[${i}]`, item);
  }
}

function money(e: Errors, path: string, v: unknown): void {
  if (!isObj(v) || typeof v.currency !== "string" || !CURRENCY.test(v.currency) || !Number.isInteger(v.minor)) {
    e.add(path, "bad-money");
  }
}

function addendsAgree(e: Errors, path: string, addends: unknown, total: unknown): void {
  if (Array.isArray(addends) && addends.length > 0 && isObj(total)) {
    const currencies = new Set(addends.map((a) => (isObj(a) ? a.currency : undefined)));
    if (currencies.size !== 1 || !currencies.has(total.currency)) {
      e.add(path, "total-currency-mismatch");
    }
  }
}

function pattern(e: Errors, path: string, v: unknown): void {
  if (!isObj(v) || !oneOf(PATTERN_KINDS, v.kind)) {
    e.add(path, "bad-pattern");
    return;
  }
  switch (v.kind) {
    case "found":
      handles(e, `${path}.handles`, v.handles);
      if (!isCount(v.count) || (Array.isArray(v.handles) && v.handles.length !== v.count)) {
        e.add(`${path}.count`, "count-mismatch");
      }
      if (v.atLeast !== undefined && v.atLeast !== true) {
        e.add(`${path}.atLeast`, "bad-flag");
      }
      break;
    case "detail":
      list(e, `${path}.items`, v.items, (p, item) => stated(e, p, item, "optional"), 1);
      break;
    case "total":
      list(e, `${path}.addends`, v.addends, (p, item) => stated(e, p, item, "required"), 1);
      money(e, `${path}.total`, v.total);
      addendsAgree(e, `${path}.total`, v.addends, v.total);
      break;
    case "newest-or-next":
      stated(e, `${path}.item`, v.item, "never");
      if (v.which !== "newest" && v.which !== "next") {
        e.add(`${path}.which`, "bad-which");
      }
      break;
    case "partial":
      list(e, `${path}.addends`, v.addends, (p, item) => stated(e, p, item, "required"));
      handles(e, `${path}.missing`, v.missing);
      if (Array.isArray(v.missing) && v.missing.length === 0) {
        e.add(`${path}.missing`, "partial-needs-a-missing-record");
      }
      if (Array.isArray(v.addends) && v.addends.length > 0) {
        money(e, `${path}.total`, v.total);
        addendsAgree(e, `${path}.total`, v.addends, v.total);
      } else if (v.total !== null) {
        e.add(`${path}.total`, "total-without-addends");
      }
      break;
    case "not-found":
      strings(e, `${path}.searched`, v.searched, (s) => s.length > 0, "empty");
      break;
    case "detail-not-found":
      if (!isCount(v.count) || v.count === 0) {
        e.add(`${path}.count`, "bad-count");
      }
      break;
    case "which-one":
      handles(e, `${path}.candidates`, v.candidates);
      if (Array.isArray(v.candidates) && v.candidates.length < 2) {
        e.add(`${path}.candidates`, "which-one-needs-two");
      }
      break;
    case "cant-add":
      if (!oneOf(CANT_ADD_REASONS, v.reason)) {
        e.add(`${path}.reason`, "bad-reason");
      }
      list(e, `${path}.listed`, v.listed, (p, item) => stated(e, p, item, "required"));
      break;
    default:
      break;
  }
}

function chip(e: Errors, path: string, v: unknown): void {
  if (isObj(v) && v.kind === "none") {
    return;
  }
  if (isObj(v) && v.kind === "set") {
    handles(e, `${path}.handles`, v.handles);
    if (Array.isArray(v.handles) && v.handles.length === 0) {
      e.add(`${path}.handles`, "empty-chip");
    }
    return;
  }
  e.add(path, "bad-chip");
}

function coverage(e: Errors, path: string, v: unknown): void {
  if (!isObj(v) || !oneOf(BUDGETS, v.endedBy) || !isCount(v.recordsRead)) {
    e.add(path, "bad-coverage");
  }
}

function userTurn(e: Errors, path: string, t: Obj): void {
  if (typeof t.say !== "string" || t.say.trim().length === 0) {
    e.add(`${path}.say`, "empty");
  }
  action(e, `${path}.action`, t.action);
  handles(e, `${path}.ticks`, t.ticks);
  pattern(e, `${path}.pattern`, t.pattern);
  chip(e, `${path}.chip`, t.chip);
  if (t.coverage !== undefined) {
    coverage(e, `${path}.coverage`, t.coverage);
  }
  if (t.field !== undefined && t.field !== null && typeof t.field !== "string") {
    e.add(`${path}.field`, "bad-field");
  }
  const kind = isObj(t.action) ? t.action.kind : undefined;
  const second = kind === "search" || kind === "about-selection" || kind === "new-subject";
  if (!second && Array.isArray(t.ticks) && t.ticks.length > 0) {
    e.add(`${path}.ticks`, "ticks-without-second-step");
  }
  const pk = isObj(t.pattern) ? t.pattern.kind : undefined;
  if ((kind === "which-one") !== (pk === "which-one")) {
    e.add(`${path}.pattern`, "which-one-action-and-pattern-differ");
  }
  if ((kind === "not-about-records") !== (pk === "not-about-records")) {
    e.add(`${path}.pattern`, "refusal-action-and-pattern-differ");
  }
}

function lifecycleTurn(e: Errors, path: string, t: Obj): void {
  if (!oneOf(LIFECYCLE_EVENTS, t.event)) {
    e.add(`${path}.event`, "bad-event");
  }
  if (t.event === "different-person") {
    if (!(typeof t.person === "string" && t.person.length > 0)) {
      e.add(`${path}.person`, "needs-person");
    }
  }
  if (t.event === "source-removed" && !(typeof t.source === "string" && t.source.length > 0)) {
    e.add(`${path}.source`, "needs-source");
  }
  const x = t.expect;
  if (!isObj(x)) {
    e.add(`${path}.expect`, "not-an-object");
    return;
  }
  const cleared = Array.isArray(x.cleared) ? new Set(x.cleared) : new Set();
  if (!(CLEARED_ITEMS.every((item) => cleared.has(item)) && cleared.size === CLEARED_ITEMS.length)) {
    e.add(`${path}.expect.cleared`, "must-clear-everything");
  }
  if (!oneOf(LIFECYCLE_MESSAGES, x.message)) {
    e.add(`${path}.expect.message`, "bad-message");
  }
  if (typeof x.stoppedWork !== "boolean" || typeof x.lateResultsDiscarded !== "boolean") {
    e.add(`${path}.expect`, "bad-flags");
  }
  if (t.inFlight !== undefined && (typeof t.inFlight !== "string" || x.lateResultsDiscarded !== true)) {
    e.add(`${path}.expect.lateResultsDiscarded`, "in-flight-needs-discard");
  }
}

/** Validate one conversation. Returns every error found; an empty list means valid. */
export function validateConversation(v: unknown, path = "$"): FormatError[] {
  const e = new Errors();
  if (!isObj(v)) {
    e.add(path, "not-an-object");
    return e.list;
  }
  for (const key of ["id", "category", "person"]) {
    if (typeof v[key] !== "string" || (v[key] as string).length === 0) {
      e.add(`${path}.${key}`, "missing");
    }
  }
  if (!(typeof v.now === "string" && ISO_INSTANT.test(v.now))) {
    e.add(`${path}.now`, "bad-date");
  }
  if (!Array.isArray(v.turns) || v.turns.length === 0) {
    e.add(`${path}.turns`, "empty");
    return e.list;
  }
  for (const [i, turn] of v.turns.entries()) {
    const p = `${path}.turns[${i}]`;
    if (!isObj(turn)) {
      e.add(p, "not-an-object");
    } else if (turn.kind === "user") {
      userTurn(e, p, turn);
    } else if (turn.kind === "pick") {
      handles(e, `${p}.handle`, [turn.handle]);
      pattern(e, `${p}.pattern`, turn.pattern);
      chip(e, `${p}.chip`, turn.chip);
    } else if (turn.kind === "lifecycle") {
      lifecycleTurn(e, p, turn);
    } else {
      e.add(`${p}.kind`, "bad-kind");
    }
  }
  return e.list;
}

/** Validate a list of conversations; ids must be unique. */
export function validateConversations(v: unknown): FormatError[] {
  if (!Array.isArray(v)) {
    return [{ code: "not-an-array", path: "$" }];
  }
  const errors = v.flatMap((c, i) => validateConversation(c, `$[${i}]`));
  const seen = new Set<string>();
  for (const [i, c] of v.entries()) {
    const id = isObj(c) && typeof c.id === "string" ? c.id : undefined;
    if (id !== undefined && seen.has(id)) {
      errors.push({ code: "duplicate-id", path: `$[${i}].id` });
    }
    if (id !== undefined) {
      seen.add(id);
    }
  }
  return errors;
}
