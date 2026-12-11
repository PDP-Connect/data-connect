// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./not-copied.rule.ts";

const file = "apps/console/src/app/(console)/example.ts";
defineScanRule(rule);

test("source: not-copied reports a separate message for a copy that did not happen", () => {
  for (const snippet of [
    "const text = 'Some records were not copied.';",
    "const text = 'Not copied this time';",
    "const text = 'Some records could not be copied.';",
    "const text = 'DataConnect couldn’t copy these records.';",
    "const text = 'This item has not been copied yet.';",
    "const text = 'The sync did not copy your messages.';",
    "const text = 'Some messages weren’t copied.';",
    // A value splits the phrase.
    "const text = `${count} ${noun} could not be copied after several tries.`;",
    "const text = `Not copied: ${kinds}.`;",
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
  const jsx = rule.violations("const view = <p>Some records were not copied.</p>;", `${file}x`);
  assert.notEqual(jsx.length, 0, "JSX text");
  const split = rule.violations("const view = <p>{count} could not be copied.</p>;", `${file}x`);
  assert.equal(split.length, 1, "JSX text split by a value is one hit");
});

test("source: not-copied permits delegates, other sentences, and comments", () => {
  for (const snippet of [
    "const text = gapDetailSentences(source, words);",
    "const text = 'Your records are copied every day.';",
    "const text = 'DataConnect copied 12 records.';",
    "const text = 'Copy the address.';",
    "const text = 'The copy button was not found.';",
    "// 'Some records were not copied.'",
    // A copy that happened, with a value in it.
    "const text = `Copied ${count} records, not ${other}.`;",
  ]) {
    assert.deepEqual(rule.violations(snippet, file), [], snippet);
  }
});

test("source: the one home for what did not copy is exempt", () => {
  assert.ok(Object.hasOwn(rule.exempt ?? {}, "apps/console/src/app/(console)/lib/not-copied-words.ts"));
});
