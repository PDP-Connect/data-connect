// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import postcss from "postcss";
import { shippedConsoleCss } from "./explore/compiled-console-css.harness.ts";

const APPROVED_COLOR_SCHEMES = new Map([
  [":root", "light"],
  ['[data-theme="light"]', "light"],
  ['[data-theme="dark"]', "dark"],
]);

function verifyColorSchemes(css: string, file: string): void {
  const found = new Set<string>();
  const unexpected: string[] = [];
  postcss.parse(css, { from: file }).walkDecls(/^color-scheme$/i, (decl) => {
    const rule = decl.parent;
    const selectors = rule?.type === "rule" ? rule.selectors : [];
    // A nested selector or any enclosing at-rule is not the top-level theme declaration.
    // Rules that combine selectors are permitted only when every selector is an exact
    // allowlisted one and requests that selector's expected value.
    const allowed = rule?.type === "rule" && rule.parent?.type === "root" &&
      selectors.length > 0 && !decl.important &&
      selectors.every((selector) => APPROVED_COLOR_SCHEMES.get(selector) === decl.value);
    if (!allowed) {
      unexpected.push(`${file}:${decl.source?.start?.line ?? "?"}: ${selectors.join(", ") || rule?.type || "root"} { ${decl.toString()} }`);
      return;
    }
    for (const selector of selectors) found.add(selector);
  });
  assert.deepEqual(unexpected, [], "color-scheme is allowed only on top-level theme selectors");
  for (const selector of APPROVED_COLOR_SCHEMES.keys()) assert.ok(found.has(selector), `${file}: missing ${selector} color-scheme`);
}

const themeRules = `
:root { color-scheme: light; }
[data-theme="light"] { color-scheme: light; }
[data-theme="dark"] { color-scheme: dark; }
`;

for (const [name, css] of [
  ["nested selector", '.scope { [data-theme="dark"] { color-scheme: dark; } }'],
  ["supports", '@supports (color: red) { [data-theme="dark"] { color-scheme: dark; } }'],
  ["container", '@container (width > 40rem) { [data-theme="dark"] { color-scheme: dark; } }'],
  ["media", '@media (width > 40rem) { [data-theme="dark"] { color-scheme: dark; } }'],
  ["layer", '@layer utilities { [data-theme="dark"] { color-scheme: dark; } }'],
  ["html root", "html:root { color-scheme: light; }"],
  ["universal selector", "* { color-scheme: light; }"],
  ["body", "body { color-scheme: dark; }"],
  ["mixed selector list", ':root, body { color-scheme: light; }'],
  ["capitalized property", "body { COLOR-SCHEME: dark; }"],
  ["wrong value", '[data-theme="dark"] { color-scheme: light; }'],
] as const) {
  test(`color-scheme rejects ${name} with a file and line`, () => {
    assert.throws(() => verifyColorSchemes(themeRules + css, "fixture.css"), /fixture\.css:5:/);
  });
}

test("compiled Console theme sets light and dark color schemes", async () => {
  verifyColorSchemes(await shippedConsoleCss(), "compiled-console.css");
});
