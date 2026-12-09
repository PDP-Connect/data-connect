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
import ts from "typescript";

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

function isTokensFile(path: string): boolean {
  return path === TOKENS_FILE;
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

/**
 * The grids that leave their columns to size themselves: "line: selector". Safari sizes such a column from the
 * widest thing in it (a row of tabs, a long word), so the grid grows past its box and the page is cut off on a
 * phone. Chrome does not, so a check in Chrome alone misses it. Every grid names its columns, minmax(0, 1fr) for one.
 */
export function gridsWithoutColumns(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const found: string[] = [];
  for (const rule of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selector = "", body = ""] = rule;
    if (/(?:^|[;\s])display:\s*grid\s*(?:;|$)/.test(body) && !/grid-template(?:-columns)?\s*:/.test(body)) {
      const line = stripped.slice(0, (rule.index ?? 0) + selector.length).split("\n").length;
      found.push(`${line}: ${selector.trim().replace(/\s+/g, " ")}`);
    }
  }
  return found;
}

test("every grid in the site CSS names its columns, so no column grows to fit its content", () => {
  for (const file of siteFiles(/\.css$/)) {
    assert.deepEqual(gridsWithoutColumns(readFileSync(file, "utf8")), [], relative(SRC, file));
  }
});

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
  assert.notDeepEqual(gridsWithoutColumns(".a { display: grid; gap: var(--scale-8); }"), []);
  assert.deepEqual(gridsWithoutColumns(".a { display: grid; grid-template-columns: minmax(0, 1fr); }"), []);
  assert.deepEqual(gridsWithoutColumns(".a { display: inline-grid; place-items: center; }"), []);
});

/* ------------------------------------------------------------------ The site follows the app's brand. */

const REPO_ROOT = join(SRC, "..", "..", "..");
const BRAND_TOKENS_DIR = join(REPO_ROOT, "reference-implementation", "vendor", "brand", "styles", "tokens");

/**
 * The site's controls that are the app's button: the main buttons (site-cta, and site-cta--small). Their look comes
 * from buttonVariants; the site's rules for them set size only.
 */
const APP_BUTTON_CLASSES = ["site-cta"];

/**
 * Differences from the app that are known and deliberate, each with why. A control here is styled by the site
 * because the shared parts have nothing for it yet; it still takes the app's corner, hover fill and focus ring.
 * Remove an entry when the shared part lands and the control is built from it.
 */
export const LISTED_DIFFERENCES: Readonly<Record<string, string>> = {
  "--site-small": "14px secondary text at every width; the app's --text-body is its main reading size and grows to 16px on phones",
  "site-bar__theme": "waiting for the shared icon button: a borderless icon control, which the shared button does not have",
  "site-terminal__copy": "waiting for the shared icon button: a borderless compact control, which the shared button does not have",
};

/** The controls in LISTED_DIFFERENCES: class names, not tokens. */
const WAITING_CONTROLS = Object.keys(LISTED_DIFFERENCES).filter((name) => !name.startsWith("--"));

/** What a waiting control must take from the app: "property: value" in its base rule, and its hover fill. */
export function waitingControlViolations(css: string, name: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const body = (selector: string): string => new RegExp(`(?:^|})\\s*${selector.replace(/[.:]/g, "\\$&")}\\s*\\{([^{}]*)\\}`).exec(stripped)?.[1] ?? "";
  const found: string[] = [];
  if (!/border-radius:\s*var\(--radius-control\)/.test(body(`.${name}`))) found.push(`.${name}: corner is not the app's --radius-control`);
  if (!/background:\s*var\(--muted\)/.test(body(`.${name}:hover`))) found.push(`.${name}:hover: fill is not the app's --muted`);
  if (/box-shadow|outline/.test(body(`.${name}:focus-visible`))) found.push(`.${name}:focus-visible: sets its own focus ring`);
  return found;
}

/** What a rule on one of those controls may set: its size. */
const BUTTON_SIZE_PROPERTIES = new Set(["width", "min-width", "min-height", "padding", "padding-inline", "font-size", "gap"]);

/** Whether a CSS selector (".name") or a class string ("name") names one of those classes; "name--x" counts too. */
const namesButtonClass = (text: string, where: "selector" | "classes"): boolean =>
  APP_BUTTON_CLASSES.some((name) => new RegExp(where === "selector" ? `\\.${name}(?![\\w])` : `(?<![\\w-])${name}(?![\\w])`).test(text));

/** The declarations, other than size, in every rule whose selector names one of those controls: "line: selector: property". */
export function buttonRuleViolations(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const found: string[] = [];
  for (const rule of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selector = "", body = ""] = rule;
    if (!namesButtonClass(selector, "selector")) continue;
    const line = stripped.slice(0, (rule.index ?? 0) + selector.length).split("\n").length;
    for (const declaration of body.matchAll(/(?:^|;)\s*(-?-?[a-z-]+)\s*:/g)) {
      const property = declaration[1] ?? "";
      if (!BUTTON_SIZE_PROPERTIES.has(property)) found.push(`${line}: ${selector.trim().replace(/\s+/g, " ")}: ${property}`);
    }
  }
  return found;
}

/** Each place a TSX source names one of those controls' classes outside a buttonVariants(...) call: "line: text". */
export function buttonClassWithoutButtonVariants(source: string, fileName = "source.tsx"): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const insideButtonVariants = (node: ts.Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "buttonVariants") return true;
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && namesButtonClass(node.text, "classes") && !insideButtonVariants(node)) {
      found.push(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * Site tokens that hold a value of their own where the brand has a kind of value: a literal colour (a color-mix
 * of brand tokens is not one), a font family, or a corner. Each is for something the app has no version of.
 * A new entry is a deliberate, reviewed addition; a token that only reads brand tokens needs none.
 */
export const SITE_ONLY_VALUES: Readonly<Record<string, string>> = {
  "--site-frame-radius": "corner of the browser-window frame drawn around a picture of the app",
  "--site-radius-bubble": "corner of a chat bubble in the opening's moment cards",
  "--site-radius-card": "corner of the opening's answer card and the wall's area cards",
  "--site-radius-paint": "corner of a painted panel (opening picture, app frame, closing)",
  "--site-radius-tile": "corner of a service tile floating on the painting, as a share of its size",
  "--site-shadow-awake": "lift of a tile the opening's stage is drawing from",
  "--site-shadow-float": "shadow of a card or frame floating on the painting",
  "--site-shadow-tile": "shadow of a tile or chip resting on the painting",
};

const LITERAL_COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(|\b(?:black|white)\b/i;
const FONT_FAMILY = /["']|\b(?:serif|sans-serif|monospace|system-ui|ui-sans-serif|ui-monospace)\b/;

/** Custom properties declared in a CSS source: [name, value] in order, every block and media query included. */
export function customProperties(source: string): [string, string][] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  return [...stripped.matchAll(/(?:^|[{;\s])(--[\w-]+)\s*:\s*([^;{}]*)/g)].map((match) => [match[1] ?? "", (match[2] ?? "").trim()]);
}

/** Why a site token needs an allowlist entry, or null when it only reads the brand. */
export function ownValueKind(name: string, value: string): string | null {
  const literal = value.replace(/var\([^()]*\)|url\([^()]*\)/g, "");
  if (/radius/.test(name)) return "corner";
  if (/font(?:-family)?$/.test(name) || FONT_FAMILY.test(literal)) return "font family";
  if (LITERAL_COLOUR.test(literal)) return "colour";
  return null;
}

test("every site-cta, the light/dark toggle and Copy in the TSX get their look from the app's button (buttonVariants)", () => {
  for (const file of siteFiles(/\.tsx$/)) {
    assert.deepEqual(buttonClassWithoutButtonVariants(readFileSync(file, "utf8"), file), [], relative(SRC, file));
  }
});

test("each listed difference from the app still exists, and a waiting control takes the app's corner, hover fill and focus ring", () => {
  const css = readFileSync(join(SRC, "styles/site.css"), "utf8");
  const tokens = readFileSync(join(SRC, TOKENS_FILE), "utf8");
  const tsx = siteFiles(/\.tsx$/).map((file) => readFileSync(file, "utf8")).join("\n");
  for (const name of Object.keys(LISTED_DIFFERENCES)) {
    if (name.startsWith("--")) assert.ok(new RegExp(`${name}\\s*:`).test(tokens), `${name} is no longer declared: remove it from LISTED_DIFFERENCES`);
    else assert.ok(tsx.includes(`"${name}"`), `${name} is no longer used as a plain class: remove it from LISTED_DIFFERENCES`);
  }
  for (const name of WAITING_CONTROLS) assert.deepEqual(waitingControlViolations(css, name), [], name);
});

test("every rule for .site-cta sets size only; the look is the app's button", () => {
  for (const file of siteFiles(/\.css$/)) {
    assert.deepEqual(buttonRuleViolations(readFileSync(file, "utf8")), [], relative(SRC, file));
  }
});

test("each site token with its own colour, font or corner is named, with what it is for", () => {
  const declared = customProperties(readFileSync(join(SRC, TOKENS_FILE), "utf8"));
  const needing = [...new Set(declared.filter(([name, value]) => ownValueKind(name, value) !== null).map(([name]) => name))].sort();
  const unnamed = needing.filter((name) => !(name in SITE_ONLY_VALUES)).map((name) => `${name} (${declared.filter(([n]) => n === name).map(([, v]) => v).join(" | ")})`);
  assert.deepEqual(unnamed, [], "add each to SITE_ONLY_VALUES with what site-only thing it is for, or make it read a brand token");
  const stale = Object.keys(SITE_ONLY_VALUES).filter((name) => !needing.includes(name));
  assert.deepEqual(stale, [], "these SITE_ONLY_VALUES entries no longer hold a value of their own: remove them");
});

test("the site declares no custom property the brand's tokens declare", () => {
  const brandFiles = readdirSync(BRAND_TOKENS_DIR).filter((name) => name.endsWith(".css"));
  assert.ok(brandFiles.length > 0, `no brand token files in ${BRAND_TOKENS_DIR}`);
  const brand = new Set(brandFiles.flatMap((name) => customProperties(readFileSync(join(BRAND_TOKENS_DIR, name), "utf8")).map(([property]) => property)));
  assert.ok(brand.has("--foreground") && brand.has("--radius-pill"), "brand token names were not read");
  for (const file of [TOKENS_FILE, "styles/site.css"]) {
    const redeclared = [...new Set(customProperties(readFileSync(join(SRC, file), "utf8")).map(([property]) => property))].filter((property) => brand.has(property));
    assert.deepEqual(redeclared, [], `${file} redeclares the brand's own tokens`);
  }
});

test("the brand checks catch what they are for", () => {
  assert.notDeepEqual(buttonRuleViolations(".site-cta { min-height: var(--x); border-radius: var(--radius-pill); }"), []);
  assert.notDeepEqual(buttonRuleViolations("@media (min-width: 560px) { .site-cta:hover { translate: 0 1px; } }"), []);
  assert.notDeepEqual(buttonRuleViolations(".site-open .site-cta--small { background: var(--card); }"), []);
  assert.deepEqual(buttonRuleViolations(".site-cta { gap: var(--a); min-height: var(--b); padding-inline: var(--c); font-size: var(--d); } .site-ctaish { color: red; }"), []);
  assert.notDeepEqual(buttonClassWithoutButtonVariants('<a className="site-cta" />'), []);
  assert.notDeepEqual(buttonClassWithoutButtonVariants("<a className={`site-cta ${x}`} />"), []);
  assert.deepEqual(buttonClassWithoutButtonVariants('<a className={buttonVariants({ className: "site-cta", variant: "ghost" })} />'), []);
  assert.deepEqual(waitingControlViolations(".x { border-radius: var(--radius-control); } .x:hover { background: var(--muted); }", "x"), []);
  assert.notDeepEqual(waitingControlViolations(".x { border-radius: var(--radius-pill); } .x:hover { background: var(--muted); }", "x"), []);
  assert.notDeepEqual(waitingControlViolations(".x { border-radius: var(--radius-control); } .x:hover { background: var(--card); }", "x"), []);
  assert.notDeepEqual(waitingControlViolations(".x { border-radius: var(--radius-control); } .x:hover { background: var(--muted); } .x:focus-visible { outline: 0; }", "x"), []);
  assert.equal(ownValueKind("--a", "0 1px 2px rgb(0 0 0 / 5%)"), "colour");
  assert.equal(ownValueKind("--a", "color-mix(in oklab, var(--foreground) 12%, transparent)"), null);
  assert.equal(ownValueKind("--a", "color-mix(in oklab, var(--foreground) 12%, #fff)"), "colour");
  assert.equal(ownValueKind("--a-radius", "var(--radius)"), "corner");
  assert.equal(ownValueKind("--a", '"Inter", sans-serif'), "font family");
  assert.equal(ownValueKind("--a", "var(--shadow-raised)"), null);
});
