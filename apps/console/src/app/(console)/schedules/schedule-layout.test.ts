// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("Schedules and the Explore loading screen add no gutter of their own", () => {
  assert.doesNotMatch(read("page.tsx"), /<main[^>]*\bpx-/);
  assert.doesNotMatch(read("../explore/loading.tsx"), /\bpx-\d/);
});

test("the cadence selector and Pause say which source they change", () => {
  const src = read("schedule-row.tsx");
  assert.match(read("../components/source-cadence-control.tsx"), /aria-label=\{`How often \$\{name\} syncs`\}/);
  assert.match(src, /aria-label=\{`\$\{enabled \? "Pause" : "Resume"\} syncing/);
});

test("the Schedules page words its count line with the shared summary function", () => {
  assert.match(read("page.tsx"), /scheduleSummaryLine\(/);
});
