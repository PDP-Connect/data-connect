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

test("source: the approval instruction 'started this yourself a moment ago' is not a written time", () => {
  const file = "apps/console/src/current.ts";
  assert.deepEqual(rule.violations('"Approve only if you started this yourself a moment ago."', file), []);
  assert.ok(rule.violations('"You started this yourself a moment ago, 5m ago"', file).length);
  assert.ok(rule.violations('"Updated a moment ago"', file).length, "any other 'ago' is still flagged");
});
