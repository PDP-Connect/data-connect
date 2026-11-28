// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

// Round 11 (F15): every group on Settings has a heading, and no row stands alone as its own group.
test("every Settings group has a heading", () => {
  const groups = page.match(/<RowGroup[^>]*>/g) ?? [];
  assert.ok(groups.length >= 3);
  for (const tag of groups) assert.match(tag, /label=/, tag);
});

test("Notifications sits in the first group, not alone", () => {
  assert.match(page, /<RowGroup label="Access and alerts">[\s\S]*<NotificationsRow[\s\S]*<\/RowGroup>\s*<RowGroup label="Updates">/);
});

// GRAMMAR.md 3: a row's status is its one second line, under the name, at every width.
test("a row's status goes under its label", () => {
  const row = readFileSync(new URL("../components/row.tsx", import.meta.url), "utf8");
  assert.match(row, /<span className="rr-g-row__name">\{name\}<\/span>\s*\{second \? <span className="rr-g-row__second">/);
});
