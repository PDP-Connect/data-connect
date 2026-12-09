// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./dates.rule.ts";

defineScanRule(rule);

test("source: dates flags a second writer and misleading fallback wording, not timezone detection", () => {
  const file = "apps/console/src/app/(console)/data-sources/[connector]/[stream]/page.tsx";
  const iso = "const text = `Saved ${new Date(at).toISOString().slice(0, 10)}`";
  for (const source of [
    'new Intl.DateTimeFormat(lang, { timeZone }).format(at)',
    'at.toLocaleDateString(lang)',
    'at.toLocaleTimeString(lang)',
    'at.toLocaleString(lang, { dateStyle: "short" })',
    'new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(at)',
    'at.toLocaleDateString(["en-GB", "en-US"])',
    'function show(at: number, language = "en-GB") { return language; }',
    'function show({ at, language = "en-GB" }: Props) { return language; }',
    '"Unknown time"', '"AN UNKNOWN TIME"', '"Time not known"', '"Date not known"', iso,
    "<td>{new Date(at).toISOString().slice(0, 10)}</td>",
    'new Date(at).toISOString().replace("T", " ")',
  ]) assert.ok(rule.violations(source, file).length, source);
  for (const source of [
    'new Intl.DateTimeFormat("en-GB", { timeZone }).resolvedOptions().timeZone',
    'new Intl.DateTimeFormat().resolvedOptions().timeZone',
    'size.toLocaleString(lang, { maximumFractionDigits: 1 })',
    // Reading numbers out of a date, a locale table and a number formatter write no date for a person.
    'new Intl.DateTimeFormat("en-CA", { day: "2-digit", month: "2-digit", timeZone, year: "numeric" }).formatToParts(at)',
    'new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "longOffset" }).formatToParts(date)',
    'const labels = { "en-GB": "English (UK)", "en-CA": "English (Canada)" };',
    'new Intl.NumberFormat("en-GB").format(count)',
    'const supported = Intl.DateTimeFormat.supportedLocalesOf(["en-GB", "en-CA"]);',
    'const dayKey = (ms: number) => new Date(ms).toISOString().replace(/\\.\\d+Z$/, "Z");',
    // Calendar math and query keys are not display: seen in the explorer's window and the day cut.
    "const since = new Date(now - 86_400_000).toISOString().slice(0, 10);",
    "const stamp = `${new Date(startMs).toISOString().slice(0, 19)}+00:00`;",
    "const key = new Date(ms).toISOString().slice(0, 10); return key;",
    '// Date not known\n personDate(at, zone, language, now)',
  ]) assert.deepEqual(rule.violations(source, file), [], source);
  const technical = "apps/console/src/app/(console)/settings/technical/page.tsx";
  assert.deepEqual(rule.violations(iso, technical), []);
  assert.ok(rule.violations('"Time not known"', technical).length);
  assert.ok(rule.violations("at.toLocaleDateString(lang)", technical).length);
});

test("source: dates catches a stored date converted on its way to a date writer", () => {
  const file = "apps/console/src/app/(console)/sources/[connector]/source-dates.ts";
  // The source-page label currently passes the result of new Date(value) to personDate.
  const body = `
    import { personDate, type PersonZone } from "../../history/day-cut.ts";
    function sourceDateLabel(value: string, zone: PersonZone, language: string, now: number) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return "date unavailable";
      return personDate(date.getTime(), zone, language, now);
    }
  `;
  assert.deepEqual(rule.violations(body, file), ["line 6: stored date parsed before the date writer"]);
  assert.deepEqual(rule.violations(body.replace("personDate(date.getTime()", "personDate(value"), file), []);

  const importWriter = 'import { personDateTime as words } from "@pdpp/display/date-words";';
  assert.ok(rule.violations(importWriter + ' words(Date.parse(record.at), zone, language, now);', file).length);
  assert.ok(rule.violations(importWriter + ' words(new Date(record.at).toISOString(), zone, language, now);', file).length);
  assert.deepEqual(rule.violations(importWriter + ' words(record.at, zone, language, Date.parse(reference));', file), []);
  assert.deepEqual(rule.violations(importWriter + ' function row(words: Function) { words(Date.parse(record.at)); }', file), []);
  const unrelated = 'function personDate(value: number) { return value; } personDate(Date.parse(key));';
  assert.deepEqual(rule.violations(unrelated, file), []);
});

test("source: dates catches a stored date converted on its way to formatRelative, which takes it as stored", () => {
  const file = "apps/console/src/app/(console)/settings/signed-in-sessions.tsx";
  const writer = 'import { formatRelative } from "@pdpp/display";';
  assert.deepEqual(rule.violations(writer + " formatRelative(new Date(row.lastSeenAt * 1000), now, person);", file), ["line 1: stored date parsed before the date writer"]);
  assert.deepEqual(rule.violations(writer + " const date = new Date(value); formatRelative(date, now, person);", file), ["line 1: stored date parsed before the date writer"]);
  assert.deepEqual(rule.violations(writer + " formatRelative(row.lastSeenAt * 1000, now, person);", file), []);
  assert.deepEqual(rule.violations(writer + " formatRelative(value, Date.now(), person);", file), []);
});
