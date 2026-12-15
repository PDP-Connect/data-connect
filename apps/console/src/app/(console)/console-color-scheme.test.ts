// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import postcss from "postcss";
import { shippedConsoleCss } from "./explore/compiled-console-css.harness.ts";

test("compiled Console theme sets light and dark color schemes", async () => {
  const rules = new Map<string, string>();
  const nested: string[] = [];
  postcss.parse(await shippedConsoleCss()).walkDecls("color-scheme", declaration => {
    if (declaration.parent?.type !== "rule") return;
    // A color-scheme hidden in @media/@layer (at any depth) can override the
    // per-theme declarations below only under some conditions, so the theme
    // would no longer be the single source of truth for light-dark().
    const ancestors: string[] = [];
    let node = declaration.parent.parent;
    while (node) {
      if (node.type === "atrule" && (node.name === "media" || node.name === "layer")) {
        ancestors.unshift(`@${node.name} ${node.params}`.trim());
      }
      node = node.parent;
    }
    for (const selector of declaration.parent.selectors) {
      if (ancestors.length > 0) {
        nested.push(`${ancestors.join(" > ")} > ${selector} { color-scheme: ${declaration.value} }`);
      } else if (rules.has(selector) && rules.get(selector) !== declaration.value) {
        nested.push(`${selector} { color-scheme: ${declaration.value} } conflicts with ${rules.get(selector)}`);
      } else {
        rules.set(selector, declaration.value);
      }
    }
  });
  assert.deepEqual(nested, [], "color-scheme must not be declared inside @media/@layer or conflict");
  assert.equal(rules.get(":root"), "light");
  assert.equal(rules.get('[data-theme="light"]'), "light");
  assert.equal(rules.get('[data-theme="dark"]'), "dark");
});
