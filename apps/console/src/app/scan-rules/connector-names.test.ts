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

test("source: JSON counts exact manifest keys and values, not descriptions or compounds", () => {
  const path = "apps/console/src/lib/connector-icons/colors.json";
  const source = '{\n  "am\\u0061zon": true,\n  "key": "codex",\n  "format": ["whatsapp_chat_export"],\n  "unrelated": ["codex documentation", "github/user", "whatsapp_chat_export_zip"]\n}';
  assert.deepEqual(rule.violations(source, path).map(hit => hit.split(":")[0]), ["line 2", "line 3", "line 4"]);
  const display = "reference-implementation/vendor/display/src/identity/labels.json";
  assert.equal(rule.violations('{"connector":"claude-code"}', display).length, 1);
  assert.deepEqual(rule.violations('{"codex":', path), []);
  assert.deepEqual(rule.violations('{"codex":true}', "reference-implementation/vendor/operator-ui/src/labels.json"), []);
  assert.deepEqual(rule.violations('{"codex":true}', "apps/console/src/lib/connector-demo.json"), []);
});

for (const [shape, positive, negative] of [
  ["includes argument", 'id.includes(("codex" as string))', 'id.includes("codex documentation")'],
  ["startsWith argument", 'key.startsWith("chatgpt")', 'key.startsWith("chatgpt/")'],
  ["endsWith argument", 'key.endsWith("chatgpt")', 'key.endsWith("/chatgpt")'],
  ["has argument", 'ids.has("codex")', 'ids.has("display-name")'],
  ["get argument", 'names.get("amazon")', 'names.get("display-name")'],
  ["computed method", 'ids[("has" as const)](("codex")!)', 'ids["unknown"]("codex")'],
  ["mixed membership", '(["amazon", 0, other] as const).includes(id)', '["amazon", 0, other].join(" ")'],
  ["spread membership", '[...(["amazon", 0] as const), other].includes(id)', '[..."amazon", other].includes(id)'],
  ["set membership", '(new Set((["amazon", 0, other] satisfies unknown[]))).has(id)', 'new Set(["amazon", 0, other]).values()'],
  ["set with char iterable", 'new Set(["amazon", other]).has(id)', 'new Set("amazon").has(id)'],
  ["literal element key", 'flags[("amazon" as const)!]', 'flags["amazon documentation"]'],
  ["wrapped object key", 'const flags = { [("amazon" satisfies string)]: true };', 'const flags = { title: ("amazon" as const) };'],
  ["grouped comparison", 'if ((id === (("amazon" satisfies string)!))) pick();', 'if ((id === ("amazon documentation" as const))) pick();'],
  ["record key", 'type Decisions = Record<("amazon" | "other"), boolean>;', 'type Labels = Record<string, "amazon" | "other">;'],
] as const) {
  test("source: connector identity detection for " + shape, () => {
    assert.equal(rule.violations(positive, file).length, 1);
    assert.deepEqual(rule.violations(negative, file), []);
  });
}

test("source: dynamic module specifiers are not branching on connector identity", () => {
  assert.deepEqual(rule.violations('const mod = import("github/user"); const other = require("github/user");', file), []);
});
