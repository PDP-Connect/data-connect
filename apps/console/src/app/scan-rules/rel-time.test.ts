// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./rel-time.rule.ts";

defineScanRule(rule);

test("source: handwritten short and full relative phrases and a second formatter are flagged", () => {
  const file = "apps/console/src/current.ts";
  for (const source of ['"Just NOW"', '"5m ago"', '"5 min ago"', '`updated ${count} hours ago`', 'new Intl.RelativeTimeFormat(lang)']) {
    assert.ok(rule.violations(source, file).length, source);
  }
  assert.deepEqual(rule.violations('/* just now */\n// "5 minutes ago"\nrelativeTime(at, { now, language, zone })', file), []);
  assert.equal(rule.exempt?.["reference-implementation/vendor/display/src/time/timestamp.ts"], undefined);
});

test("source: only the two fixed approval advice sentences may say a moment ago", () => {
  const file = "apps/console/src/current.ts";
  for (const advice of ["Approve only if you started this yourself a moment ago.", "Allow this only if you started it yourself a moment ago."]) {
    assert.deepEqual(rule.violations(JSON.stringify(advice), file), [], advice);
  }
  assert.ok(rule.violations('"You allowed this a moment ago."', file).length);
});

test("source: formatRelative is always given the person's language and zone", () => {
  const file = "apps/console/src/current.ts";
  assert.ok(rule.violations("formatRelative(date, Date.now())", file).length);
  assert.ok(rule.violations("formatRelative(value)", file).length);
  assert.deepEqual(rule.violations("formatRelative(value, Date.now(), { language, zone })", file), []);
  assert.deepEqual(rule.violations("formatRelative(value, now, person)", file), []);
});

test("source: fixed approval advice is allowed while elapsed-time copy is flagged", () => {
  const file = "reference-implementation/vendor/display/src/identity/approval-words.ts";
  const advice = "Approve only if you started this yourself a moment ago.";
  assert.deepEqual(rule.violations(JSON.stringify(advice), file), []);
  assert.equal(rule.violations('"Started a moment ago."', file).length, 1);
  assert.equal(rule.violations(JSON.stringify(advice + " Requested just now."), file).length, 1);
});
