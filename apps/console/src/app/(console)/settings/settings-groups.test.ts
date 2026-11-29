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

function group(label: string) {
  return page.split(`<RowGroup label="${label}">`)[1]?.split("</RowGroup>")[0] ?? "";
}

test("Settings places tools, pairing and experimental sources under their tasks", () => {
  assert.equal(page.includes('label="Advanced"'), false);
  assert.ok(group("Access and alerts").includes("<DesktopPairingSetting"));
  for (const name of [
    "Tokens for scripts and tools",
    "Collectors on your devices",
    "Webhooks",
    "Sign-in apps for data sources",
  ]) {
    assert.ok(group("Tools and integrations").includes(name), name);
  }
  assert.ok(group("Help and checks").includes('name="Server checks"'));
  const updates = group("Updates");
  assert.ok(updates.includes("Data source updates"));
  assert.ok(updates.indexOf("<DeveloperModeSetting") > updates.indexOf("Data source updates"));
});
