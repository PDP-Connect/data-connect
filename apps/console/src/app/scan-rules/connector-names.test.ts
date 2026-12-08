// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./connector-names.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/app/source-hints.ts";
for (const [name, snippet] of [
  ["comparison", 'const hidden = id === "claude-code";'],
  ["switch", 'switch(id) { case "codex": break; }'],
  ["array", 'const platformHints = ["codex"];'],
  ["Set", 'const platformHints = new Set(["codex"]);'],
  ["object key", 'const hints = { "claude-code": true };'],
  ["computed object key", 'const hints = { ["claude-code"]: true };'],
] as const) {
  test(`source: connector identity in a ${name} cannot select display behavior`, () => {
    assert.equal(rule.violations(snippet, file).length, 1);
  });
}

test("source: manifested visibility, ordinary text and comments do not branch on connector identity", () => {
  const clean = 'const hidden = stream.display?.hide_from_owner_records; const text = "codex"; // id === "claude-code"';
  assert.deepEqual(rule.violations(clean, file), []);
});

test("source: a connector word among search keywords is not a table of connectors", () => {
  assert.deepEqual(rule.violations('const keywords = ["connect", "ai apps", "mcp", "claude", "codex", "chatgpt"];', file), []);
  assert.equal(rule.violations('const apps = ["chatgpt", "claude-code", "other"];', file).length, 1);
});

test("source: named demo and practice files are outside the rule", () => {
  const snippet = 'const examples = ["claude-code"];';
  assert.deepEqual(rule.violations(snippet, "apps/console/src/app/connector-demo.ts"), []);
  assert.deepEqual(rule.violations(snippet, "reference-implementation/vendor/display/src/connector-practice.ts"), []);
});
