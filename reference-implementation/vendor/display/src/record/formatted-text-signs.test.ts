// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { formattedRecordExcerpt, formattedRecordText, formattedTextSigns } from "./formatted-text-signs.ts";

test("only strong formatting evidence changes undeclared prose", () => {
  for (const text of ["```js\nx()\n```", "# Heading", "###### Heading", "Use **this**", "[Example](https://example.test)"]) {
    assert.ok(formattedTextSigns(text), text);
  }
  for (const text of ["*", "a * b", "snake_case", "`", "`snippet`", "1. 2.", "#hashtag", "```js\nx()", "** loose **"]) {
    assert.ok(!formattedTextSigns(text), text);
  }
});

test("preview removes strong marks only when the selected body format allows it", () => {
  const text = "## Heading\nUse **this**:\n```js\nx()\n```\n[Example](https://example.test)";
  assert.equal(formattedRecordExcerpt(text), "Heading\nUse this:\nx()\nExample");
  assert.equal(formattedRecordExcerpt(text, "text/plain"), text);
  assert.equal(formattedRecordExcerpt(text, "text/csv"), text);
  assert.equal(formattedRecordText("plain words", "text/markdown; charset=UTF-8"), true);
  assert.equal(formattedRecordExcerpt("a * b and a_c"), "a * b and a_c");
});
