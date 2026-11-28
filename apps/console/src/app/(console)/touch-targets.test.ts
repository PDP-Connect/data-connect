// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const globals = readFileSync(join(here, "..", "globals.css"), "utf8");
const sourcesCss = readFileSync(join(here, "sources", "sources-view.css"), "utf8");

function coarseBlocks(css: string): string {
  return css.split("@media (pointer: coarse)").slice(1).join("\n");
}

test("a bare checkbox is drawn at 22px on a coarse pointer, pressed through its 44px label", () => {
  const coarse = coarseBlocks(globals);
  assert.match(coarse, /input\[type="checkbox"\][^{}]*\{[^}]*height:\s*22px/);
  assert.match(coarse, /label:has\(>\s*input\[type="checkbox"\][^{]*\{[^}]*min-height:\s*44px/);
});

test("the row menu trigger is 44px on a coarse pointer", () => {
  const coarse = coarseBlocks(sourcesCss);
  assert.match(coarse, /\.rr-s-menu-trigger[^{}]*\{[^}]*(width|min-width):\s*44px/);
  assert.match(coarse, /\.rr-s-menu-trigger[^{}]*\{[^}]*(height|min-height):\s*44px/);
});

// Round 7 (F30, F47): `.pdpp-btn--sm` sets min-height: 0 outside any layer, so the Tailwind class
// `min-h-11` on a small button lost and the button drew 33px tall.
test("a small button that asks for min-h-11 gets it, whatever the brand sheet says", () => {
  assert.match(globals, /\.pdpp-btn--sm\.min-h-11\s*\{[^}]*min-height:\s*44px/);
});

// Round 11 (F3): the drawn box of a button is 44px on a touch screen; the invisible hit area is not enough.
test("buttons that draw a box get a 44px min-height under a coarse pointer, outside any layer", () => {
  const rule = /@media \(pointer: coarse\) \{\s*\.pdpp-btn,\s*\[data-slot="button"\],\s*\[class~="group\/button"\],[^{]*\{[^}]*min-height: 44px !important;/.exec(globals);
  assert.ok(rule, "one unlayered coarse-pointer rule for every button");
});

// Round 11 (F27): an outlined button has one size, in the brand sheet and in operator-ui.
// GRAMMAR.md 5 replaces it with two sizes for every button: regular 36px and large 44px.
test("every button draws one of the two sizes whatever size it asks for", () => {
  const read = (rel: string) => readFileSync(join(here, "..", "..", "..", "..", "..", "reference-implementation", "vendor", rel), "utf8");
  const grammar = readFileSync(join(here, "..", "..", "styles", "grammar.css"), "utf8");
  const tokens = readFileSync(join(here, "..", "..", "styles", "ink-carbon.css"), "utf8");
  assert.match(tokens, /--button-regular: 36px;/);
  assert.match(tokens, /--button-large: 44px;/);
  assert.match(grammar, /\.pdpp-btn,\s*\.pdpp-btn--sm,\s*\.pdpp-btn--ghost\.pdpp-btn--sm \{\s*min-height: var\(--button-regular\);/);
  assert.match(grammar, /\.pdpp-btn--lg \{\s*min-height: var\(--button-large\);/);
  const sizes = read("operator-ui/src/ui/button.tsx");
  for (const size of ["default", "sm", "xs"]) assert.match(sizes, new RegExp(`\\n\\s+${size}: "h-9 `), size);
  assert.match(sizes, /\n\s+lg: "h-11 /);
});