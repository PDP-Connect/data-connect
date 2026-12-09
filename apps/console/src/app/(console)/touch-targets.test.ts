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
  assert.match(coarse, /input\[type="checkbox"\][^{}]*\{[^}]*height:\s*var\(--scale-22\)/);
  assert.match(coarse, /label:has\(>\s*input\[type="checkbox"\][^{]*\{[^}]*min-height:\s*var\(--scale-44\)/);
});

test("the row menu trigger is 44px on a coarse pointer", () => {
  const coarse = coarseBlocks(sourcesCss);
  assert.match(coarse, /\.rr-s-menu-trigger[^{}]*\{[^}]*(width|min-width):\s*var\(--scale-44\)/);
  assert.match(coarse, /\.rr-s-menu-trigger[^{}]*\{[^}]*(height|min-height):\s*var\(--scale-44\)/);
});

// Round 11 (F3) drew every button 44px tall on a touch screen. The grammar (round 2, owner's decision):
// the drawn button is 36px or 44px; the press area is at least 44px through an invisible hit area.
test("every button's press area is at least 44px on a coarse pointer, without drawing it 44px", () => {
  const hitArea = /@media \(pointer: coarse\) \{\s*@layer base \{\s*:where\(a\[href\], button, summary, \[role="button"\], \[role="link"\]\) \{\s*position: relative;\s*\}\s*:where\(a\[href\], button, summary, \[role="button"\], \[role="link"\]\)::after \{[^}]*width: max\(100%, var\(--scale-44\)\);\s*height: max\(100%, var\(--scale-44\)\);/;
  assert.match(globals, hitArea);
  assert.doesNotMatch(globals, /min-height: 44px !important/);
  assert.doesNotMatch(globals, /\.pdpp-btn--sm\.min-h-11/);
  const grammar = readFileSync(join(here, "..", "..", "styles", "grammar.css"), "utf8");
  assert.match(grammar, /\.pdpp-btn\.min-h-11,\s*\[data-slot="button"\]\.min-h-11 \{\s*min-height: var\(--button-regular\);/);
});

test("the row menu trigger is 44px in a narrow window whatever its pointer reports", () => {
  const narrow = sourcesCss.split("@media (max-width: 560px)").slice(1).join("\n");
  assert.match(narrow, /\.rr-s-menu-trigger[^{}]*\{[^}]*width:\s*var\(--scale-44\)/);
  assert.match(narrow, /\.rr-s-menu-trigger[^{}]*\{[^}]*height:\s*var\(--scale-44\)/);
});

// Round 11 (F27): an outlined button has one size, in the brand sheet and in operator-ui.
// GRAMMAR.md 5 replaces it with two sizes for every button: regular 36px and large 44px.
test("every button draws one of the two sizes whatever size it asks for", () => {
  const read = (rel: string) => readFileSync(join(here, "..", "..", "..", "..", "..", "reference-implementation", "vendor", rel), "utf8");
  const grammar = readFileSync(join(here, "..", "..", "styles", "grammar.css"), "utf8");
  const tokens = readFileSync(join(here, "..", "..", "styles", "grammar-tokens.css"), "utf8");
  assert.match(tokens, /--button-regular: var\(--scale-36\);/);
  assert.match(tokens, /--scale-36: 36px;/);
  assert.match(tokens, /--button-large: var\(--scale-44\);/);
  assert.match(tokens, /--scale-44: 44px;/);
  assert.match(grammar, /\.pdpp-btn,\s*\.pdpp-btn--sm,\s*\.pdpp-btn--ghost\.pdpp-btn--sm \{\s*min-height: var\(--button-regular\);/);
  assert.match(grammar, /\.pdpp-btn--lg,\s*\.pdpp-btn--lg\.min-h-11 \{\s*min-height: var\(--button-large\);/);
  const sizes = read("operator-ui/src/ui/button.tsx");
  for (const size of ["default", "sm", "xs"]) assert.match(sizes, new RegExp(`\\n\\s+${size}: "h-9 `), size);
  assert.match(sizes, /\n\s+lg: "h-11 /);
});

// On a touch screen the base layer gives every summary an invisible, absolutely placed ::after hit area.
// The account menu's chevron is its own ::after and an in-flow flex item: it must put the position back,
// or it is drawn over the middle of the name (a long name at 360 px showed "Maxi⌄mili…").
// A static box ignores the hit area's top and left, so the position is the whole fix.
test("the account menu's chevron stays in flow beside the name on a touch screen", () => {
  const css = readFileSync(join(here, "components", "shell-account.module.css"), "utf8");
  const chevron = css.match(/\.summary::after \{([^}]*)\}/)?.[1] ?? "";
  assert.match(chevron, /position:\s*static/);
});
