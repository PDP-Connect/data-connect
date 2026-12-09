// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import postcss from "postcss";

// A failure said inside a setup step (Connect an app, step 2) was drawn at the verdict size, larger
// than every other line of the step. Inside a step it takes the size of the step's own lines.
test("a verdict inside a setup step has the size of the step's lines", async () => {
  const root = postcss.parse(await readFile(new URL("../../../styles/grammar.css", import.meta.url), "utf8"));
  const declared = (selector: string, property: string) => {
    let value: string | undefined;
    root.walkRules((rule) => {
      if (rule.selectors.includes(selector)) rule.walkDecls(property, (decl) => { value = decl.value; });
    });
    return value;
  };
  const stepLine = declared(".rr-g-second", "font-size");
  assert.ok(stepLine, "the step's lines have a size");
  assert.notEqual(declared(".rr-g-verdict", "font-size"), stepLine, "outside a step a verdict stays larger");
  assert.equal(declared(".rr-g-steps-path .rr-g-verdict", "font-size"), stepLine);
  assert.equal(declared(".rr-g-steps-path .rr-g-verdict", "line-height"), declared(".rr-g-second", "line-height"));
});
