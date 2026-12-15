// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import postcss from "postcss";
import { shippedConsoleCss } from "./explore/compiled-console-css.harness.ts";

test("compiled Console theme sets light and dark color schemes", async () => {
  const rules = new Map<string, string>();
  postcss.parse(await shippedConsoleCss()).walkDecls("color-scheme", declaration => {
    if (declaration.parent?.type === "rule") {
      for (const selector of declaration.parent.selectors) rules.set(selector, declaration.value);
    }
  });
  assert.equal(rules.get(":root"), "light");
  assert.equal(rules.get('[data-theme="light"]'), "light");
  assert.equal(rules.get('[data-theme="dark"]'), "dark");
});
