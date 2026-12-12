// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./needs-you.rule.ts";

const file = "apps/console/src/app/(console)/example.ts";
defineScanRule(rule);

test("source: needs-you reports inline copies outside the wording or evidence home", () => {
  for (const snippet of [
    "const text = 'Needs You';",
    "const text = 'needs your action';",
    "const title = `${name} needs you`;",
    "const text = `${a}`;\nconst title = `${name} needs you`;"
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
  const jsx = rule.violations("const view = <h3>Needs your action</h3>;", `${file}x`);
  assert.notEqual(jsx.length, 0, "JSX text");
});

test("source: needs-you permits delegates, unrelated expressions, and comments", () => {
  for (const snippet of [
    "const title = needsYouOf(name);",
    "const label = NEEDS_YOU;",
    "// 'Needs you'",
    // Two templates on neighbouring lines are not one string that runs between them.
    "const a = `${x}`;\nconst b = x ? 1 : 2;\nconst c = `${y} wants a reply`;\n// needs you"
  ]) {
    assert.deepEqual(rule.violations(snippet, file), [], snippet);
  }
});

test("source: British spelling in person-facing text fails, American spelling passes", () => {
  for (const snippet of [
    "const text = 'We do not recognise this colour.';",
    "const text = 'Organise your behaviour.';",
    "const text = 'Ask them to authorise it.';",
    "const text = 'That source is unrecognised.';",
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
  const jsx = rule.violations("const view = <p>We do not recognise this.</p>;", `${file}x`);
  assert.notEqual(jsx.length, 0, "JSX text");
  for (const snippet of [
    "const text = 'We do not recognize this color.';",
    "const text = 'Organize your behavior.';",
    "const label = unrecognisedStopReason;",
    "// recognise colour behaviour",
  ]) {
    assert.deepEqual(rule.violations(snippet, file), [], snippet);
  }
});
