// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./counts.rule.ts";

const file = "apps/console/src/app/(console)/example.ts";
defineScanRule(rule);

test("source: counts reports inline copies outside the wording or evidence home", () => {
  for (const snippet of [
    "const label = count === 1 ? 'record' : 'records';",
    "const label = n != null ? n : count !== 1 ? other : 'record';",
    "const label = count > 1 ? `Remove all ${count}` : 'Remove';",
    "const label = value.toLocaleString();",
    "const label = value.toLocaleString('en-US');",
    "const number = new Intl.NumberFormat(language);",
    "const list = new Intl.ListFormat(language);",
    "const plural = new Intl.PluralRules(language);",
    "return `${list.slice(0, -1).join(', ')}, and ${last}`;",
    "const last = parts.pop();\nreturn `${parts.join(', ')} and ${last}`;"
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
});

test("source: counts permits delegates, unrelated expressions, and comments", () => {
  for (const snippet of [
    "const label = countWords(count, forms, language);",
    "const when = date.toLocaleString('en-US', { timeZone: 'UTC' });",
    "const first = count === 1 ? a : b;",
    // Not a count: a route choice, a data choice, a date's own toLocaleString, a currency format.
    "const href = sources.length > 1 ? '/data-sources' : '/data-sources/one';",
    "const id = n === 1 ? null : 'gmail';",
    "const when = createdAt.toLocaleString();",
    "const when = new Date(value).toLocaleString('en-US');",
    "const money = new Intl.NumberFormat('en-US', { style: 'currency', currency });",
    "// const label = value.toLocaleString();"
  ]) {
    assert.deepEqual(rule.violations(snippet, file), [], snippet);
  }
});
