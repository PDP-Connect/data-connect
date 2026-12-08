// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./records-kept.rule.ts";

const file = "apps/console/src/app/(console)/example.ts";
defineScanRule(rule);

test("source: records-kept reports inline copies outside the wording or evidence home", () => {
  for (const snippet of [
    "const text = 'Your records are kept.';",
    "const text = 'Your records stay.';",
    "const text = `Records, sync history, and schedule are kept.`;"
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
  const jsx = rule.violations("const view = <p>Syncing stops. Your records stay.</p>;", `${file}x`);
  assert.notEqual(jsx.length, 0, "JSX text");
});

test("source: records-kept permits delegates, unrelated expressions, and comments", () => {
  for (const snippet of [
    "const promise = recordsKept(language, kept);",
    "const title = 'These settings are kept.';",
    // A privacy statement about where data stays is not the kept promise.
    "const note = 'Your questions and records stay here.';",
    "// 'Your records stay.'",
    "const a = `${x}`;\nconst b = x ? 1 : 2;\nconst c = `${y} and records`;\nconst d = 'they stay';"
  ]) {
    assert.deepEqual(rule.violations(snippet, file), [], snippet);
  }
});
