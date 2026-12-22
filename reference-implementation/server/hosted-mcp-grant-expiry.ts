// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner-selectable grant expiry for the hosted MCP picker.
 *
 * `expires_at` is set by the authorization server (Grant fields), and nothing
 * in the spec requires it to be null or forbids offering the owner a say. The
 * picker hardcoded no expiry and described it in a footnote — "This
 * authorization has no scheduled end date." — so the only durable outcome
 * available was indefinite access, and the sentence read as a protocol
 * constraint rather than the default it actually was.
 *
 * This makes it a choice with a bounded default. The strongest precedent in
 * the corpus is Google's: it states a concrete resolved date ("this access
 * will expire on August 4, 2026") and makes indefinite access an explicit
 * opt-in rather than the default. That polarity is the right one — an owner
 * who wants to grant forever should have to say so, and an owner who does
 * nothing should end up with an access window that closes on its own.
 *
 * **Expiry is not the access mode.** `spec-core.md:889` lists grant validity,
 * data temporal scope, and access pattern as three orthogonal concepts that
 * MUST NOT be conflated. Expiry answers "how long does this authorization
 * stay valid"; `access_mode` answers "may the client read repeatedly or
 * once"; `time_range` answers "which records". This module owns only the
 * first, and its copy never restates the other two — the previous footnote's
 * failure was exactly that it did, contradicting the radio above it.
 *
 * For `single_use` no expiry is resolved here: the grant gets a fixed 24-hour
 * end (`HOSTED_SINGLE_USE_TTL_MS`) when it is approved, and a grant that
 * allows one token issuance is marked consumed when that token row is
 * inserted. A hosted package inserts its tokens inside the approval itself
 * (`persistHostedPackageAtomically`), so both the 24 hours and "consumed"
 * start at approval, not at first read. On the server-drawn page it is the
 * "24 hours" choice of one list.
 */

import { approvalChooseEndDate, approvalDurationChoiceLabels, approvalEndDayBounds } from "@pdpp/display";
import { isRealCalendarDay, isValidTimeZone, startOfNextZoneDayMs } from "@pdpp/display/zone";
import { sortInstant } from "./sort-instant.ts";

/** An expiry option the picker offers. `days: null` means no scheduled end. */
export interface GrantExpiryOption {
  readonly days: number | null;
  /** Stable form value; what the POST carries. */
  readonly id: string;
  /** What the owner reads on the control. */
  readonly label: string;
}

/**
 * The offered windows. 90 days is the default because it is long enough that
 * a working agent integration does not break in normal use, and short enough
 * that a forgotten grant closes by itself within a quarter.
 */
export const HOSTED_MCP_GRANT_EXPIRY_OPTIONS: readonly GrantExpiryOption[] = Object.freeze([
  Object.freeze({ days: 90, id: "90d", label: approvalDurationChoiceLabels["90d"] }),
  Object.freeze({ days: 365, id: "1y", label: approvalDurationChoiceLabels["1y"] }),
  Object.freeze({ days: null, id: "never", label: approvalDurationChoiceLabels.never }),
]);

export const HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID = "90d";

/**
 * One answer to "For how long" on the server-drawn approval page.
 *
 * The page asks one question, so it posts one field (`grant_duration`). Each
 * choice stands for exactly one (access mode, expiry choice) pair, the two
 * fields the approval path has always validated; the server expands the choice
 * into them in `expandGrantDuration` and nothing downstream sees a new field.
 * Single-use ignores the expiry (see `resolveGrantExpiry`), so its expiry id is
 * empty and its 24-hour end is the issuance backstop, not a dated expiry.
 */
export interface GrantDurationChoice {
  readonly accessMode: "continuous" | "single_use";
  /** The `grant_expiry` vocabulary id the choice stands for; empty for single-use. */
  readonly expiryId: string;
  /** Stable form value; what the POST carries in `grant_duration`. */
  readonly id: keyof typeof approvalDurationChoiceLabels;
  readonly label: string;
}

export const HOSTED_MCP_GRANT_DURATION_CHOICES: readonly GrantDurationChoice[] = Object.freeze([
  Object.freeze({ accessMode: "single_use", expiryId: "", id: "24h", label: approvalDurationChoiceLabels["24h"] }),
  ...HOSTED_MCP_GRANT_EXPIRY_OPTIONS.map((option) =>
    Object.freeze({
      accessMode: "continuous",
      expiryId: option.id,
      id: option.id as GrantDurationChoice["id"],
      label: option.label,
    } as const)
  ),
]);

/**
 * The fifth choice, "Pick a date": access lasts through the end of a day the person picks. It is not in
 * `HOSTED_MCP_GRANT_DURATION_CHOICES` because it stands for no fixed expiry id; its date arrives in
 * `GRANT_END_DATE_FIELD` and becomes the `grant_expiry` the approval path validates and digests.
 */
export const HOSTED_MCP_CUSTOM_GRANT_DURATION_ID = "custom" as const satisfies GrantDurationChoice["id"];
export const GRANT_END_DATE_FIELD = "grant_end_date";
/**
 * The person's named time zone ("Asia/Tokyo"), sent with a picked day by a page that runs scripts. The day then
 * ends at its last instant in that zone; without it the day ends in UTC. It is digested with the day, so a change
 * to either needs a new confirmation.
 */
export const GRANT_EXPIRY_ZONE_FIELD = "grant_expiry_zone";

/** The refusal for a zone that is not a named zone this server knows. */
export const GRANT_EXPIRY_ZONE_ERROR = "This server does not know your time zone, so it cannot end access on a day you pick. Choose another length.";

/** A named zone ("Europe/Paris", "UTC") the server knows; never an offset such as "+05:30". */
export function isNamedTimeZone(zone: string): boolean {
  return zone.length <= 128 && /^[A-Za-z][A-Za-z0-9_+/-]*$/u.test(zone) && isValidTimeZone(zone);
}

/** The choice selected when the page loads. */
export const HOSTED_MCP_DEFAULT_GRANT_DURATION_ID = HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID as GrantDurationChoice["id"];

const DURATION_ERROR = "Choose how long this access should last.";

/** The refusal for a request whose length fields disagree, or that arrives where a length can no longer change. */
export const GRANT_DURATION_OUT_OF_DATE = "This page is out of date. Start again to choose how long this access should last.";

/**
 * Expand a posted `grant_duration` into the `access_mode` and `grant_expiry`
 * the approval path validates, or say why it cannot.
 *
 * Returns null when the request does not carry the field at all, so a request
 * that still posts the two older fields (a page opened before this change) is
 * handled exactly as it always was. A request that carries the new field AND
 * either older field is refused: honouring one over the other could grant
 * longer than the person chose on either, so the only safe answer is to start
 * again. An unknown value is an error, never a default.
 *
 * Every route that can issue calls this on its body, so none can ignore the
 * field. Routes that take a decision already saved (the two-step confirm)
 * refuse the field outright instead: see `refusesGrantDuration`.
 */
export function expandGrantDuration(
  body: Record<string, unknown>,
  nowMs: number = Date.now()
): { error: string } | { accessMode: string; grantExpiry: string } | null {
  if (body.grant_duration === undefined) {
    return null;
  }
  const hasOlderField = (value: unknown) => value !== undefined && !(typeof value === "string" && value.trim() === "");
  if (hasOlderField(body.access_mode) || hasOlderField(body.grant_expiry)) {
    return { error: GRANT_DURATION_OUT_OF_DATE };
  }
  const submitted = typeof body.grant_duration === "string" ? body.grant_duration.trim() : "";
  if (submitted === HOSTED_MCP_CUSTOM_GRANT_DURATION_ID) {
    // Only a whole date is an answer. A missing date, or a value that is not one ("90d"), is refused rather than
    // read as a quick-fill id or the default, so the saved end is always the day the person picked.
    const date = typeof body[GRANT_END_DATE_FIELD] === "string" ? body[GRANT_END_DATE_FIELD].trim() : "";
    const zone = readZone(body[GRANT_EXPIRY_ZONE_FIELD]);
    if (zone === false) {
      return { error: GRANT_EXPIRY_ZONE_ERROR };
    }
    const dated = date ? resolveDatedExpiry(date, nowMs, zone ?? "UTC") : null;
    if (!dated) {
      return { error: approvalChooseEndDate };
    }
    return "error" in dated ? dated : { accessMode: "continuous", grantExpiry: date };
  }
  const choice = HOSTED_MCP_GRANT_DURATION_CHOICES.find((candidate) => candidate.id === submitted);
  if (!choice) {
    return { error: DURATION_ERROR };
  }
  return { accessMode: choice.accessMode, grantExpiry: choice.expiryId };
}

/**
 * The longest dated expiry an owner may pick, in days.
 *
 * The quick-fill options top out at a year; a bare date picker with no ceiling
 * would let a mis-typed year (2226 for 2026) become a two-century grant that
 * looks, on the confirmation, exactly like a correct one. Five years is well
 * past any plausible deliberate choice while still closing that gap — and an
 * owner who genuinely wants unbounded access has "Until I remove it", which says so
 * out loud instead of hiding behind a far-future date.
 */
const MAX_DATED_EXPIRY_DAYS = 5 * 365;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest dated expiry, in days, for a page that works out its own bounds in the person's zone. */
export const GRANT_EXPIRY_MAX_DAYS = MAX_DATED_EXPIRY_DAYS;

/**
 * The days "Pick a date" accepts in `timeZone` (UTC when the page sent none): today through the last day that ends
 * within five years. The date field's `min` and `max` and the server's check are this one result.
 */
export function grantExpiryDateBounds(nowMs = Date.now(), timeZone = "UTC"): { min: string; max: string } {
  return approvalEndDayBounds(nowMs, timeZone, MAX_DATED_EXPIRY_DAYS);
}

/** The posted zone: undefined when none was sent, false when one was sent that is not a named zone. */
function readZone(value: unknown): string | undefined | false {
  if (value === undefined || value === null) {
    return undefined;
  }
  const zone = typeof value === "string" ? value.trim() : "";
  if (!zone && typeof value === "string") {
    return undefined;
  }
  return isNamedTimeZone(zone) ? zone : false;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolve a bare `YYYY-MM-DD` the owner typed into a date picker.
 *
 * Returns null when the value is not a date at all, so the caller can fall
 * through to the option-id vocabulary; returns `{ error }` when it IS a date
 * but not one this server will grant, so a rejected date never reads as an
 * unrecognized keyword.
 *
 * Resolved to the END of the chosen day in `timeZone` (the person's zone, or
 * UTC when the page sent none), because an owner who picks "December 2" means
 * access lasts through December 2, not until its first instant. The end is the
 * last millisecond before the next day starts there, so a day with a clock
 * change (23 or 25 hours) still ends at its own midnight. Today is allowed;
 * yesterday is refused, on the same calendar as the date field's bounds.
 */
function resolveDatedExpiry(raw: string, nowMs: number, timeZone: string): { error: string } | { expiresAt: string } | null {
  if (!ISO_DATE_RE.test(raw)) {
    return null;
  }
  if (!isRealCalendarDay(raw)) {
    return { error: "That is not a date this server can use. Pick another." };
  }
  const bounds = grantExpiryDateBounds(nowMs, timeZone);
  if (raw < bounds.min) {
    return { error: "Choose today or a later day." };
  }
  if (raw > bounds.max) {
    return { error: "Choose an end date within five years, or choose no end date." };
  }
  return { expiresAt: new Date(startOfNextZoneDayMs(raw, timeZone) - 1).toISOString() };
}

/**
 * Resolve the exact instant an owner's API client sends as the end of a grant: an RFC 3339 date-time with its offset,
 * bounded like a picked day. The grant keeps milliseconds, so a finer fraction is dropped and never adds time.
 */
export function resolveExactGrantExpiry(submitted: unknown, nowMs = Date.now()): { error: string } | { expiresAt: string } {
  const raw = typeof submitted === "string" ? submitted.trim() : "";
  const end = ISO_DATE_RE.test(raw) || sortInstant(raw) === undefined ? Number.NaN : Date.parse(raw.toUpperCase());
  if (Number.isNaN(end)) {
    return { error: "Send the end as a date and time with a time zone, such as 2027-03-31T17:00:00Z." };
  }
  if (end <= nowMs) {
    return { error: "Choose an end after now." };
  }
  if (end > nowMs + MAX_DATED_EXPIRY_DAYS * DAY_MS) {
    return { error: "Choose an end within five years, or choose no end." };
  }
  return { expiresAt: new Date(end).toISOString() };
}

/** Look up an offered option by its form value. */
export function findGrantExpiryOption(id: unknown): GrantExpiryOption | null {
  const candidate = typeof id === "string" ? id.trim() : "";
  if (!candidate) {
    return null;
  }
  return HOSTED_MCP_GRANT_EXPIRY_OPTIONS.find((option) => option.id === candidate) ?? null;
}

/**
 * Resolve a submitted expiry choice into the instant the grant carries.
 *
 * Accepts either a quick-fill option id (`90d`, `1y`, `never`) or a bare
 * `YYYY-MM-DD` the owner picked, bounded to five years. Absent falls back to
 * the default.
 *
 * Returns `{ expiresAt: null }` for "no end date", which callers must render
 * as an ABSENT `expires_at` rather than an explicit null — `ResolvedGrant`
 * treats absence as "no expiry" and rejects `null` as a value.
 *
 * An unrecognized value is an error, not a silent fallback to the default.
 * Falling back would mean an owner who submitted something the server did not
 * understand gets an expiry they never chose, and the page would show no sign
 * of it. For a control whose entire purpose is bounding how long access
 * lasts, guessing is the wrong failure mode.
 */
export function resolveGrantExpiry(
  submitted: unknown,
  accessMode: string,
  nowMs: number = Date.now(),
  submittedZone?: unknown
): { error: string } | { expiresAt: string | null; zone?: string } {
  // A zone that is sent must be one the server knows, whatever the length: a page that sent it meant a day to end
  // there, and guessing UTC instead could end access hours before or after what the person read.
  const zone = readZone(submittedZone);
  if (zone === false) {
    return { error: GRANT_EXPIRY_ZONE_ERROR };
  }
  // A single_use grant has a fixed 24-hour end set at approval (auth.ts, where
  // the grant row is issued), so the picker does not offer this control for it
  // and ignores any value.
  if (accessMode === "single_use") {
    return { expiresAt: null };
  }
  const raw = typeof submitted === "string" ? submitted.trim() : "";
  // A bare date the owner picked, before the fixed vocabulary. The quick-fill
  // options are a shortcut for common windows, not the only windows allowed:
  // the consent screen offers a real date picker, and an owner who names a
  // Tuesday in March should get that Tuesday rather than a validation error.
  // `zone` is returned only here: it is part of what was chosen (and digested) only for a picked day.
  const dated = resolveDatedExpiry(raw, nowMs, zone ?? "UTC");
  if (dated) {
    return "error" in dated || !zone ? dated : { ...dated, zone };
  }
  const option = findGrantExpiryOption(raw || HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID);
  if (!option) {
    return { error: "Choose how long this access should last." };
  }
  if (option.days === null) {
    return { expiresAt: null };
  }
  return { expiresAt: new Date(nowMs + option.days * DAY_MS).toISOString() };
}

/**
 * State the expiry as a consequence the owner can act on, never as a field
 * name. "Access ends 1 December 2026." beats "expires_at: 2026-12-01" for the
 * same reason spec-core.md:545 wants temporal scope rendered in words.
 *
 * Says nothing about the access mode or the data's date range; those are
 * different questions with their own controls (spec-core.md:889).
 */
export function describeGrantExpiry(expiresAt: string | null, formatDate: (iso: string) => string): string {
  if (!expiresAt) {
    return "No scheduled end date.";
  }
  return `Access ends ${formatDate(expiresAt)}.`;
}

/**
 * True when a request carries `grant_duration` where the length is already
 * fixed (the two-step confirm). Such a request must be refused, not ignored:
 * the person sent a length the server will not apply.
 */
export function refusesGrantDuration(body: Record<string, unknown>): boolean {
  return body.grant_duration !== undefined;
}
