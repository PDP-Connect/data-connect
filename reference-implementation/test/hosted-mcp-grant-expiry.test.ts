// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for owner-selectable grant expiry.
 *
 * The picker hardcoded no expiry and described it in a footnote, so the only
 * outcome available was indefinite access and the sentence read as a protocol
 * constraint rather than the default it was. `expires_at` is set by the AS;
 * nothing requires it to be null.
 *
 * These tests pin the parts that would be easy to get subtly wrong later:
 * that "no end date" produces an ABSENT `expires_at` rather than an explicit
 * null (`ResolvedGrant` rejects null as a value), that an unrecognized
 * submission is an error rather than a silent fallback, and that the copy
 * never restates the access mode — the exact failure of the footnote this
 * replaces (spec-core.md:889 forbids conflating grant validity with access
 * pattern).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { approvalDurationChoiceLabels, approvalEndOfDay } from "@pdpp/display";
import { startOfNextZoneDayMs, zoneDayOfMs } from "@pdpp/display/zone";

import {
  HOSTED_MCP_CUSTOM_GRANT_DURATION_ID,
  HOSTED_MCP_DEFAULT_GRANT_DURATION_ID,
  HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID,
  HOSTED_MCP_GRANT_DURATION_CHOICES,
  HOSTED_MCP_GRANT_EXPIRY_OPTIONS,
  describeGrantExpiry,
  expandGrantDuration,
  findGrantExpiryOption,
  GRANT_EXPIRY_ZONE_ERROR,
  grantExpiryDateBounds,
  resolveGrantExpiry,
} from "../server/hosted-mcp-grant-expiry.ts";
import { computeHostedMcpDecisionDigest } from "../server/hosted-mcp-decision-digest.ts";

/** 2026-09-02T00:00:00Z, so expected instants are readable below. */
const NOW = Date.parse("2026-09-02T00:00:00.000Z");

const isoDay = (iso: string) => iso.slice(0, 10);

test("the default is a bounded window, not indefinite access", () => {
  // Google's polarity: an owner who does nothing gets an access window that
  // closes on its own; granting forever is an explicit choice.
  const defaultOption = findGrantExpiryOption(HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID);

  assert.ok(defaultOption);
  assert.equal(defaultOption.days, 90);
  assert.notEqual(defaultOption.days, null, "the default must not be no-expiry");
});

test("an omitted choice resolves to the bounded default", () => {
  const result = resolveGrantExpiry("", "continuous", NOW);

  assert.ok("expiresAt" in result);
  assert.equal(isoDay(result.expiresAt as string), "2026-12-01", "90 days after 2026-09-02");
});

test("each offered option resolves to the instant it names", () => {
  const ninety = resolveGrantExpiry("90d", "continuous", NOW);
  assert.ok("expiresAt" in ninety);
  assert.equal(isoDay(ninety.expiresAt as string), "2026-12-01");

  const year = resolveGrantExpiry("1y", "continuous", NOW);
  assert.ok("expiresAt" in year);
  assert.equal(isoDay(year.expiresAt as string), "2027-09-02");
});

test("no end date resolves to null, which callers must render as an absent field", () => {
  const result = resolveGrantExpiry("never", "continuous", NOW);

  assert.ok("expiresAt" in result);
  // ResolvedGrant.expires_at is absent-only: absence means no expiry and an
  // explicit null is not a valid value.
  assert.equal(result.expiresAt, null);
});

test("an unrecognized choice is an error rather than a silent default", () => {
  // Guessing would hand the owner an expiry they never chose, on the one
  // control whose purpose is bounding how long access lasts.
  const result = resolveGrantExpiry("forever-and-ever", "continuous", NOW);

  assert.ok("error" in result);
  assert.match(result.error, /how long/i);
});

test("single-use ignores the control, because expiry is not what bounds it", () => {
  // A single_use grant is consumed at first token issuance (spec-core.md:920).
  const result = resolveGrantExpiry("1y", "single_use", NOW);

  assert.ok("expiresAt" in result);
  assert.equal(result.expiresAt, null, "the picker suppresses the control for single_use");
});

test("every offered option has a distinct id and a label an owner can read", () => {
  const ids = HOSTED_MCP_GRANT_EXPIRY_OPTIONS.map((option) => option.id);

  assert.equal(new Set(ids).size, ids.length, "form values must be unambiguous");
  for (const option of HOSTED_MCP_GRANT_EXPIRY_OPTIONS) {
    assert.ok(option.label.trim().length > 0);
    // No protocol vocabulary on the owner path.
    assert.doesNotMatch(option.label, /expires_at|null|P\d+D/);
  }
});

test("expiry is described as a consequence, and never restates the access mode", () => {
  const ends = describeGrantExpiry("2026-12-01T00:00:00.000Z", isoDay);
  assert.equal(ends, "Access ends 2026-12-01.");

  const never = describeGrantExpiry(null, isoDay);
  assert.equal(never, "No scheduled end date.");

  // The footnote this replaces said "access lasts until you revoke it,
  // whichever access mode you choose above" — false under One-time access, and
  // a conflation spec-core.md:889 forbids.
  for (const copy of [ends, never]) {
    assert.doesNotMatch(copy, /revoke|one-time|ongoing|single|continuous|access mode/i);
    assert.doesNotMatch(copy, /expires_at/);
  }
});

// ─── Owner-picked dates ─────────────────────────────────────────────────────
//
// The quick-fill options are a shortcut for common windows, not the only
// windows allowed: the consent screen offers a real date picker (owner
// feedback round 2 — "arbitrary ISO-8601 grant expiry"). These pin the
// boundary between "a date this server will grant" and "a date it refuses",
// because both failure directions are silent ones — a rejected valid date
// reads to the owner as a broken control, and an accepted absurd date reads
// as a correct grant.

test("an owner-picked date resolves to the END of that day, not its first instant", () => {
  const result = resolveGrantExpiry("2026-12-02", "continuous", NOW);

  assert.ok("expiresAt" in result, "a date inside the bound must be granted");
  // An owner who picks "December 2" means access lasts THROUGH December 2.
  // Resolving to midnight would silently cut the last day off the grant.
  assert.equal(result.expiresAt, "2026-12-02T23:59:59.999Z");
});

test("a date beyond the five-year ceiling is refused, and says what to do instead", () => {
  const result = resolveGrantExpiry("2226-01-01", "continuous", NOW);

  // The mis-typed-year case: 2226 for 2026 would otherwise become a
  // two-century grant that looks, on the confirmation, exactly like a correct
  // one.
  assert.ok("error" in result, "an absurd date must not mint a two-century grant");
  assert.match(result.error, /five years/, "the owner is told the bound");
  assert.match(result.error, /no end date/i, "and the honest alternative to it");
});

test("a date in the past is refused rather than minting an already-dead grant", () => {
  const result = resolveGrantExpiry("2020-01-01", "continuous", NOW);

  assert.ok("error" in result);
  assert.match(result.error, /today or a later day/);
});

test("a rejected date never reads as an unrecognized keyword", () => {
  // Both are dates the server will not grant, so both must be answered as
  // date problems. Falling through to the option-id vocabulary would tell an
  // owner who picked a real date to "choose how long this access should last"
  // — advice that does not describe what they did wrong.
  for (const value of ["2226-01-01", "2020-01-01"]) {
    const result = resolveGrantExpiry(value, "continuous", NOW);
    assert.ok("error" in result);
    assert.doesNotMatch(result.error, /how long this access should last/);
  }
});

test("the fixed option ids still resolve, and a non-date keyword is still an error", () => {
  // The date path must not have swallowed the vocabulary the form POST uses.
  const ninety = resolveGrantExpiry("90d", "continuous", NOW);
  assert.ok("expiresAt" in ninety);
  assert.equal(ninety.expiresAt, new Date(NOW + 90 * 24 * 60 * 60 * 1000).toISOString());

  const never = resolveGrantExpiry("never", "continuous", NOW);
  assert.ok("expiresAt" in never);
  assert.equal(never.expiresAt, null);

  const nonsense = resolveGrantExpiry("whenever-i-say", "continuous", NOW);
  assert.ok("error" in nonsense);
  assert.match(nonsense.error, /how long this access should last/);
});

test("a date-shaped value that is not a real date is refused as a date problem", () => {
  // `2026-13-45` matches the shape but names no day.
  const impossibleMonth = resolveGrantExpiry("2026-13-45", "continuous", NOW);

  assert.ok("error" in impossibleMonth);
  assert.doesNotMatch(impossibleMonth.error, /how long this access should last/);

  // `Date.parse` rolls this to March 3 unless we round-trip the calendar day.
  const impossibleDay = resolveGrantExpiry("2026-02-31", "continuous", Date.parse("2026-01-01T00:00:00.000Z"));
  assert.ok("error" in impossibleDay);
  assert.doesNotMatch(impossibleDay.error, /how long this access should last/);
});

test("console approval digest binds single-use mode and custom expiry", async () => {
  const { computeHostedMcpDecisionDigest } = await import("../server/hosted-mcp-decision-digest.ts");
  const terms = { clientId: "example", accessMode: "continuous", grantExpiry: "90d", sources: [{sourceKey:"example",streamNames:["orders"]}] };
  const digest = computeHostedMcpDecisionDigest(terms);
  assert.notEqual(digest, computeHostedMcpDecisionDigest({...terms,accessMode:"single_use"}));
  assert.notEqual(digest, computeHostedMcpDecisionDigest({...terms,grantExpiry:"2027-01-20"}));
});

const dayAfter = (day: string, days = 1) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

test("the date field's bounds are exactly the days the server accepts, in UTC and in each zone", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  // Without a zone: today (UTC) is the first day, as the server checks it.
  assert.equal(grantExpiryDateBounds(now).min, "2026-11-29");
  for (const zone of [undefined, "UTC", "Asia/Tokyo", "Pacific/Kiritimati", "Pacific/Pago_Pago", "America/Los_Angeles", "Australia/Lord_Howe"]) {
    const bounds = grantExpiryDateBounds(now, zone ?? "UTC");
    const at = (day: string) => resolveGrantExpiry(day, "continuous", now, zone);
    assert.equal(bounds.min, zoneDayOfMs(now, zone ?? "UTC"), `${zone}: the first day is today there`);
    assert.ok(!("error" in at(bounds.min)), `${zone}: today is accepted`);
    assert.ok("error" in at(dayAfter(bounds.min, -1)), `${zone}: yesterday is refused`);
    assert.ok(!("error" in at(bounds.max)), `${zone}: the last day is accepted`);
    assert.ok("error" in at(dayAfter(bounds.max)), `${zone}: the day after the last is refused`);
    const last = at(bounds.max);
    assert.ok("expiresAt" in last && last.expiresAt && Date.parse(last.expiresAt) - now <= 5 * 365 * 86_400_000, `${zone}: the last day ends within five years`);
  }
});

// ── The person's zone ────────────────────────────────────────────────────────

test("a picked day with a zone ends at the end of that day there; without one, at the end of the day in UTC", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  assert.deepEqual(resolveGrantExpiry("2026-12-09", "continuous", now, "Asia/Tokyo"), { expiresAt: "2026-12-09T14:59:59.999Z", zone: "Asia/Tokyo" });
  assert.deepEqual(resolveGrantExpiry("2026-12-09", "continuous", now, "America/Los_Angeles"), { expiresAt: "2026-12-10T07:59:59.999Z", zone: "America/Los_Angeles" });
  // The page without scripts sends no zone (or an empty one): the end of the day in UTC, as before.
  assert.deepEqual(resolveGrantExpiry("2026-12-09", "continuous", now), { expiresAt: "2026-12-09T23:59:59.999Z" });
  assert.deepEqual(resolveGrantExpiry("2026-12-09", "continuous", now, ""), { expiresAt: "2026-12-09T23:59:59.999Z" });
});

test("today is accepted and yesterday refused on the calendar of the zone that was sent, and on UTC without one", () => {
  // 20:00 UTC on 9 Dec is already 05:00 on 10 Dec in Tokyo.
  const now = Date.parse("2026-12-09T20:00:00Z");
  const ok = (day: string, zone?: string) => !("error" in resolveGrantExpiry(day, "continuous", now, zone));
  assert.equal(ok("2026-12-09"), true, "UTC: today");
  assert.equal(ok("2026-12-08"), false, "UTC: yesterday");
  assert.equal(ok("2026-12-10", "Asia/Tokyo"), true, "Tokyo: today");
  assert.equal(ok("2026-12-09", "Asia/Tokyo"), false, "Tokyo: yesterday, though it is still today in UTC");
  // Today ends later than now on every branch, so the grant is never born dead.
  const today = resolveGrantExpiry("2026-12-10", "continuous", now, "Asia/Tokyo");
  assert.ok("expiresAt" in today && today.expiresAt && Date.parse(today.expiresAt) > now);
});

test("a day with a clock change ends at its own midnight", () => {
  const now = Date.parse("2026-10-01T00:00:00Z");
  // New York: 1 Nov 2026 has 25 hours (EDT to EST), 14 Mar 2027 has 23 (EST to EDT).
  const autumn = resolveGrantExpiry("2026-11-01", "continuous", now, "America/New_York");
  assert.deepEqual(autumn, { expiresAt: "2026-11-02T04:59:59.999Z", zone: "America/New_York" });
  const spring = resolveGrantExpiry("2027-03-14", "continuous", now, "America/New_York");
  assert.deepEqual(spring, { expiresAt: "2027-03-15T03:59:59.999Z", zone: "America/New_York" });
  // The instant is the last one before the next day starts there, from the shared zone calendar.
  assert.equal(Date.parse("2027-03-15T03:59:59.999Z") + 1, startOfNextZoneDayMs("2027-03-14", "America/New_York"));
});

test("a zone that is sent must be a named zone the server knows, whatever the length", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  for (const zone of ["Mars/Olympus_Mons", "+05:30", "-08:00", "Asia/Tokyo; drop", " ", 9, ["Asia/Tokyo"], {}]) {
    const sent = typeof zone === "string" && !zone.trim() ? null : zone;
    if (sent === null) continue;
    assert.deepEqual(resolveGrantExpiry("2026-12-09", "continuous", now, sent), { error: GRANT_EXPIRY_ZONE_ERROR }, JSON.stringify(zone));
    assert.deepEqual(resolveGrantExpiry("90d", "continuous", now, sent), { error: GRANT_EXPIRY_ZONE_ERROR }, `${JSON.stringify(zone)} with 90d`);
  }
  // A named zone with a fixed length is not part of that choice: the same end, and no zone to digest.
  assert.deepEqual(resolveGrantExpiry("90d", "continuous", now, "Asia/Tokyo"), resolveGrantExpiry("90d", "continuous", now));
  // "Pick a date" on the server-drawn page: the zone travels beside the day and is checked the same way.
  assert.deepEqual(expandGrantDuration({ grant_duration: "custom", grant_end_date: "2026-12-09", grant_expiry_zone: "Asia/Tokyo" }, now), { accessMode: "continuous", grantExpiry: "2026-12-09" });
  assert.deepEqual(expandGrantDuration({ grant_duration: "custom", grant_end_date: "2026-12-09", grant_expiry_zone: "+09:00" }, now), { error: GRANT_EXPIRY_ZONE_ERROR });
  assert.ok("error" in (expandGrantDuration({ grant_duration: "custom", grant_end_date: "2026-12-09", grant_expiry_zone: "Pacific/Kiritimati" }, Date.parse("2026-12-09T12:00:00Z")) ?? {}), "yesterday in Kiritimati");
});

test("the zone is digested with the picked day, and a decision without one keeps its digest", () => {
  const terms = { accessMode: "continuous", clientId: "client", grantExpiry: "2026-12-09", sources: [{ sourceKey: "s", streamNames: ["a"] }] };
  const utc = computeHostedMcpDecisionDigest(terms);
  assert.equal(computeHostedMcpDecisionDigest({ ...terms, grantExpiryZone: null }), utc, "no zone: the digest every older page computes");
  assert.equal(computeHostedMcpDecisionDigest({ ...terms, grantExpiryZone: "" }), utc);
  const tokyo = computeHostedMcpDecisionDigest({ ...terms, grantExpiryZone: "Asia/Tokyo" });
  assert.notEqual(tokyo, utc, "a zone is a different choice");
  assert.notEqual(tokyo, computeHostedMcpDecisionDigest({ ...terms, grantExpiryZone: "Europe/Paris" }), "another zone is another choice");
  assert.notEqual(tokyo, computeHostedMcpDecisionDigest({ ...terms, grantExpiry: "2026-12-10", grantExpiryZone: "Asia/Tokyo" }), "another day is another choice");
});

test("the words before allowing name the picked day, and say UTC only when the day ends there", () => {
  assert.equal(approvalEndOfDay("2026-12-09", false), "Until the end of Dec\u00a09,\u00a02026.");
  assert.equal(approvalEndOfDay("2026-12-09", true), "Until the end of Dec\u00a09,\u00a02026, UTC time.");
  for (const bad of ["", "2026-02-30", "2026-13-01", "9 Dec 2026", "2026-12-9"]) assert.equal(approvalEndOfDay(bad, true), "", bad);
});

// ── One posted length ────────────────────────────────────────────────────────

test("the five lengths come in the console's order with the shared words", () => {
  assert.deepEqual(
    HOSTED_MCP_GRANT_DURATION_CHOICES.map((choice) => [choice.id, choice.label]),
    [["24h", "24 hours"], ["90d", "90 days"], ["1y", "1 year"], ["never", "Until I remove it"]]
  );
  // "Pick a date" is the fifth: it stands for a day the person picks, not a fixed expiry.
  assert.deepEqual(
    [...HOSTED_MCP_GRANT_DURATION_CHOICES.map((choice) => choice.label), approvalDurationChoiceLabels[HOSTED_MCP_CUSTOM_GRANT_DURATION_ID]],
    Object.values(approvalDurationChoiceLabels)
  );
  assert.equal(HOSTED_MCP_DEFAULT_GRANT_DURATION_ID, "90d", "the default stays 90 days");
});

test("each length expands to the two fields the old form posted, and resolves to the same expiry", () => {
  const expected = {
    "24h": { accessMode: "single_use", expiresAt: null, grantExpiry: "" },
    "90d": { accessMode: "continuous", expiresAt: new Date(NOW + 90 * 86_400_000).toISOString(), grantExpiry: "90d" },
    "1y": { accessMode: "continuous", expiresAt: new Date(NOW + 365 * 86_400_000).toISOString(), grantExpiry: "1y" },
    never: { accessMode: "continuous", expiresAt: null, grantExpiry: "never" },
  } as const;
  for (const [id, want] of Object.entries(expected)) {
    const expanded = expandGrantDuration({ grant_duration: id });
    assert.deepEqual(expanded, { accessMode: want.accessMode, grantExpiry: want.grantExpiry });
    assert.deepEqual(resolveGrantExpiry(want.grantExpiry, want.accessMode, NOW), { expiresAt: want.expiresAt });
  }
});

test("Pick a date expands to the picked day, and refuses any answer that is not a day the server accepts", () => {
  const day = (offset: number) => new Date(NOW + offset * 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(expandGrantDuration({ grant_duration: "custom", grant_end_date: day(40) }, NOW), { accessMode: "continuous", grantExpiry: day(40) });
  assert.deepEqual(resolveGrantExpiry(day(40), "continuous", NOW), { expiresAt: `${day(40)}T23:59:59.999Z` });
  for (const bad of [undefined, "", " ", "90d", "never", "1y", day(-1), day(6 * 365), "2031-02-30", ["2031-01-01"], 20310101]) {
    const expanded = expandGrantDuration({ grant_duration: "custom", grant_end_date: bad }, NOW);
    assert.ok(expanded && "error" in expanded, `${JSON.stringify(bad)} must be refused`);
  }
  assert.deepEqual(expandGrantDuration({ grant_duration: "custom" }, NOW), { error: "Choose an end date first." });
  // Beside an older field it is refused like every other length.
  assert.ok("error" in (expandGrantDuration({ grant_duration: "custom", grant_end_date: day(40), grant_expiry: "never" }, NOW) ?? {}));
  // A day sent with another length is not a second answer.
  assert.deepEqual(expandGrantDuration({ grant_duration: "1y", grant_end_date: day(40) }, NOW), { accessMode: "continuous", grantExpiry: "1y" });
});

test("a request without the new field is left to the older two fields", () => {
  assert.equal(expandGrantDuration({}), null);
  assert.equal(expandGrantDuration({ access_mode: "single_use", grant_expiry: "never" }), null);
});

test("an unknown or malformed length is refused, never defaulted", () => {
  for (const bad of ["", " ", "7d", "once", "single_use", "2030-01-01", "24H", ["24h"], ["24h", "never"], 24, null, {}]) {
    assert.ok("error" in (expandGrantDuration({ grant_duration: bad }) ?? {}), `${JSON.stringify(bad)} must be refused`);
  }
});

test("the new field beside either older field is refused, so no mix can lengthen a grant", () => {
  for (const older of [
    { access_mode: "continuous" },
    { access_mode: "single_use" },
    { grant_expiry: "90d" },
    { grant_expiry: "never" },
    { access_mode: "continuous", grant_expiry: "never" },
  ]) {
    for (const id of ["24h", "90d", "1y", "never"]) {
      assert.ok("error" in (expandGrantDuration({ grant_duration: id, ...older }) ?? {}), `${id} + ${JSON.stringify(older)}`);
    }
  }
  // An older field that was posted empty says nothing, so it does not block the new one.
  assert.deepEqual(expandGrantDuration({ access_mode: "", grant_duration: "1y", grant_expiry: " " }), { accessMode: "continuous", grantExpiry: "1y" });
});
