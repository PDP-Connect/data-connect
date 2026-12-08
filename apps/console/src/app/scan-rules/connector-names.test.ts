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
  ["table row", 'const names = new Map([["amazon", "Amazon"], ["gmail", "Gmail"]]);'],
  ["computed object key", 'const hints = { ["claude-code"]: true };'],
  ["connector and stream name", 'const notes = new Map([["github/user", "follower counts"]]);'],
  ["connector and stream object key", 'const SUMMARIES = { "chatgpt::messages": summarize };'],
  ["file-format kind", 'switch (format) { case "whatsapp_chat_export_zip": return "Chat archive"; }'],
  ["display-name tail rewrite", 'return name.replace(/\\s+\\((?:browser sign-in|live session)\\)$/i, "");'],
  ["display-name tail in text", 'const suffix = " (Browser Sign-In)";'],
] as const) {
  test(`source: connector identity in a ${name} cannot select display behavior`, () => {
    assert.equal(rule.violations(snippet, file).length, 1);
  });
}

test("source: manifested visibility, ordinary text and comments do not branch on connector identity", () => {
  const clean = 'const hidden = stream.display?.hide_from_owner_records; const text = "codex"; // id === "claude-code"';
  assert.deepEqual(rule.violations(clean, file), []);
});

test("source: paths, module names and unrelated slashes are not a connector and stream", () => {
  assert.deepEqual(rule.violations('import notes from "github/user"; const url = "/gmail/messages"; const unit = "a/b"; const ratio = "records/second";', file), []);
});

test("source: a connector word among search keywords is not a table of connectors", () => {
  assert.deepEqual(rule.violations('const keywords = ["connect", "ai apps", "mcp", "claude", "codex", "chatgpt"];', file), []);
  assert.equal(rule.violations('const apps = ["chatgpt", "claude-code", "other"];', file).length, 1);
  // A pair that is not a row of a table of pairs.
  assert.deepEqual(rule.violations('const pair = ["amazon", "Amazon"];', file), []);
});

test("source: named demo and practice files are outside the rule", () => {
  const snippet = 'const examples = ["claude-code"];';
  assert.deepEqual(rule.violations(snippet, "apps/console/src/app/connector-demo.ts"), []);
  assert.deepEqual(rule.violations(snippet, "reference-implementation/vendor/display/src/connector-practice.ts"), []);
});
