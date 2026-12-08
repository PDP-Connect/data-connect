// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The site's look comes from tokens (MARKETING-TIER.md). site-tokens.css is the one file that may
 * hold a raw colour, size, weight, radius, shadow or spacing value. These checks fail when any
 * other CSS or TSX file under apps/site/src types one. Source-level, like the console's
 * grammar.invariants.test.ts: no server and no browser.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";

const SRC = join(dirname(new URL(import.meta.url).pathname), "..");
const TOKENS_FILE = "styles/site-tokens.css";

/** CSS properties whose values are looks, not layout structure. */
const LOOK_PROPERTY =
  /^(?:color|background(?:-color)?|border(?:-[a-z-]+)?|outline(?:-[a-z-]+)?|fill|stroke|font-size|font-weight|letter-spacing|line-height|box-shadow|text-shadow|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|gap|row-gap|column-gap|max-width|min-width|width|height|min-height|max-height)$/;
const COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color-mix)\(/i;
const LENGTH = /(?<![\w.-])-?\d*\.?\d+(?:px|rem|em|vh|vw|ch|pt|%)(?![\w-])/;
const WEIGHT = /^\s*[1-9]00\s*$/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** site-tokens.css, plus one tokens.css per opening design while the designs are compared; the chosen
    design's values move into site-tokens.css and the designs folder is deleted. */
function isTokensFile(path: string): boolean {
  return path === TOKENS_FILE || /^app\/designs\/[^/]+\/tokens\.css$/.test(path);
}

function siteFiles(extensions: RegExp): string[] {
  return walk(SRC).filter(
    (path) => extensions.test(path) && !/\.test\./.test(path) && !isTokensFile(relative(SRC, path))
  );
}

/** The raw looks in one CSS source: "line: property: value". */
export function cssViolations(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const found: string[] = [];
  stripped.split("\n").forEach((line, index) => {
    for (const declaration of line.matchAll(/(?:^|[{;])\s*(--)?([a-z-]+)\s*:\s*([^;{}]+)/g)) {
      const [, custom, property = "", rawValue = ""] = declaration;
      // Values with var() are read through the token; only what is left is raw.
      const value = rawValue.replace(/var\([^)]*\)/g, "").trim();
      const isLook = custom ? true : LOOK_PROPERTY.test(property);
      if (isLook && (COLOUR.test(value) || LENGTH.test(value) || (property === "font-weight" && WEIGHT.test(value)))) {
        found.push(`${index + 1}: ${custom ?? ""}${property}: ${rawValue.trim()}`);
      }
    }
  });
  return found;
}

/** The raw looks in one TSX source: a literal colour or length, or a Tailwind arbitrary value. */
export function tsxViolations(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/.*$/gm, "$1");
  const found: string[] = [];
  stripped.split("\n").forEach((line, index) => {
    if (
      COLOUR.test(line) ||
      LENGTH.test(line) ||
      /\b(?:p[trblxy]?|m[trblxy]?|gap(?:-[xy])?|space-[xy]|text|rounded|shadow|font|bg|w|h)-\[/.test(line) ||
      /\b(?:p[trblxy]?|m[trblxy]?|gap(?:-[xy])?)-\d/.test(line)
    ) {
      found.push(`${index + 1}: ${line.trim()}`);
    }
  });
  return found;
}

test("site CSS outside site-tokens.css holds no raw colour, size, weight, radius, shadow or spacing", () => {
  for (const file of siteFiles(/\.css$/)) {
    assert.deepEqual(cssViolations(readFileSync(file, "utf8")), [], relative(SRC, file));
  }
});

test("site TSX holds no raw colour, size, weight, radius, shadow or spacing", () => {
  for (const file of siteFiles(/\.tsx?$/)) {
    assert.deepEqual(tsxViolations(readFileSync(file, "utf8")), [], relative(SRC, file));
  }
});

test("the scan catches what it is for", () => {
  assert.notDeepEqual(cssViolations(".a { padding: 13px; }"), []);
  assert.notDeepEqual(cssViolations(".a { color: #fff; }"), []);
  assert.notDeepEqual(cssViolations(".a { font-weight: 700; }"), []);
  assert.notDeepEqual(cssViolations(".a { box-shadow: 0 1px 2px black; border-radius: 4px; }"), []);
  assert.notDeepEqual(tsxViolations('<div className="p-[13px]" />'), []);
  assert.deepEqual(cssViolations(".a { padding: var(--scale-8); margin: 0; color: var(--foreground); }"), []);
  assert.deepEqual(cssViolations("@media (min-width: 560px) { .a { gap: var(--scale-8); } }"), []);
});
