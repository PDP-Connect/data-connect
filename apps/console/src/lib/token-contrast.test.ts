// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compositeOver, contrastRatio, parseColor, type Rgba } from "./oklch-contrast.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const read = (repoPath: string) => readFileSync(resolve(root, repoPath), "utf8");

const BRAND = "reference-implementation/vendor/brand/styles/tokens/primitive.css";
const CONSOLE = "apps/console/src/styles/ink-carbon.css";
const AA_TEXT = 4.5;

type Theme = "light" | "dark";

/** `--name: value` declarations of the top-level block that starts with `selector` (comments stripped; nested media blocks ignored). */
function declarations(css: string, selector: string): Map<string, string> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const start = stripped.search(new RegExp(`^${selector.replace(/[[\]"]/g, "\\$&")}\\s*\\{`, "m"));
  assert.notEqual(start, -1, `no top-level ${selector} block`);
  const open = stripped.indexOf("{", start);
  const close = stripped.indexOf("\n}", open);
  const found = new Map<string, string>();
  let depth = 0;
  let current = "";
  for (const char of stripped.slice(open + 1, close)) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === ";" && depth === 0) {
      const colon = current.indexOf(":");
      const name = current.slice(0, colon).trim();
      if (name.startsWith("--")) found.set(name.slice(2), current.slice(colon + 1).replace(/\s+/g, " ").trim());
      current = "";
    } else current += char;
  }
  return found;
}

/**
 * What the console paints: the brand values, then the console's own values on
 * top (ink-carbon.css loads after the brand sheet), and for dark the
 * `[data-theme="dark"]` blocks on top of both (they out-rank `:root`).
 */
function effectiveTokens(theme: Theme): Map<string, string> {
  const layers = [declarations(read(BRAND), ":root"), declarations(read(CONSOLE), ":root")];
  if (theme === "dark") layers.push(declarations(read(BRAND), '[data-theme="dark"]'), declarations(read(CONSOLE), '[data-theme="dark"]'));
  return new Map(layers.flatMap((layer) => [...layer]));
}

function resolveColor(tokens: Map<string, string>, name: string, trail: string[] = []): Rgba {
  assert.ok(!trail.includes(name), `colour tokens loop: ${[...trail, name].join(" > ")}`);
  const value = tokens.get(name);
  assert.ok(value, `token --${name} is not defined`);
  const alias = /^var\(--([a-z0-9-]+)\)$/.exec(value);
  return alias ? resolveColor(tokens, alias[1] as string, [...trail, name]) : parseColor(value);
}

/** Text token, the background it sits on, and the opaque page surfaces a see-through background is painted over. */
interface Pair {
  readonly text: string;
  readonly on: string;
  readonly over?: readonly string[];
}

const PAGE_SURFACES = ["background", "card"] as const;

const pair = (text: string, on: string, over?: readonly string[]): Pair => ({ on, over, text });

/** Every text-on-background pair the tokens define (see the PR for how each group was chosen). */
const PAIRS: readonly Pair[] = [
  // Text with its own named background.
  pair("foreground", "background"),
  pair("card-foreground", "card"),
  pair("popover-foreground", "popover"),
  pair("primary-foreground", "primary"),
  pair("secondary-foreground", "secondary"),
  pair("accent-foreground", "accent"),
  pair("destructive-foreground", "destructive"),
  pair("human-foreground", "human"),
  pair("muted-foreground", "muted"),
  pair("on-primary-emphasis", "primary-emphasis"),
  pair("on-primary-emphasis-soft", "primary-emphasis"),
  pair("on-primary-emphasis-label", "primary-emphasis"),
  // Secondary text on every opaque surface.
  ...["background", "card", "popover", "secondary", "sidebar"].flatMap((surface) => [pair("muted-foreground", surface), pair("foreground-faint", surface)]),
  // Status, callout and authorship chips: text over its own see-through fill.
  ...["success", "progress", "warning", "danger", "neutral", "disabled"].map((kind) => pair(`status-${kind}-fg`, `status-${kind}-bg`, PAGE_SURFACES)),
  pair("callout-info-fg", "callout-info-bg", PAGE_SURFACES),
  pair("callout-warning-fg", "callout-warning-bg", PAGE_SURFACES),
  ...["protocol", "manifest", "client"].map((kind) => pair(`authorship-${kind}-fg`, `authorship-${kind}-wash`, PAGE_SURFACES)),
  pair("primary-on-wash", "primary-wash", PAGE_SURFACES),
  pair("success-badge-foreground", "success-wash", PAGE_SURFACES),
  pair("warning-badge-foreground", "warning-wash", PAGE_SURFACES),
  pair("danger-badge-foreground", "destructive-tint", PAGE_SURFACES),
  // Accent colours used as text on the page.
  ...["primary", "success", "warning", "destructive", "human", "edu-fg", "attention"].flatMap((accent) => PAGE_SURFACES.map((surface) => pair(accent, surface))),
];

interface PairResult {
  readonly id: string;
  readonly ratio: number;
}

function measure(theme: Theme, pairs: readonly Pair[] = PAIRS): PairResult[] {
  const tokens = effectiveTokens(theme);
  const results: PairResult[] = [];
  for (const { text, on, over } of pairs) {
    const surfaces = over ?? [undefined];
    for (const surface of surfaces) {
      const background = resolveColor(tokens, on);
      const base = surface ? compositeOver(background, resolveColor(tokens, surface)) : background;
      const ink = resolveColor(tokens, text);
      results.push({ id: `${theme}: ${text} on ${on}${surface ? ` over ${surface}` : ""}`, ratio: contrastRatio(compositeOver(ink, base), base) });
    }
  }
  return results;
}

/**
 * Pairs below AA 4.5:1 that people read today, none recoloured by the step that
 * added this test, each with the ratio it has now (rounded down to 0.01). A
 * pair listed here may not get worse: a ratio under its floor fails the test.
 * A new failure fails the test, and so does a fix: when a colour is moved,
 * delete its line here in the same change.
 */
const BELOW_AA_FLOOR: Readonly<Record<string, number>> = {
  "dark: on-primary-emphasis on primary-emphasis": 3.25,
  "dark: on-primary-emphasis-label on primary-emphasis": 1.0,
  "dark: on-primary-emphasis-soft on primary-emphasis": 1.82,
  "light: on-primary-emphasis-label on primary-emphasis": 2.64,
};

/** The disabled chip is exempt from the WCAG text rule (1.4.3 excludes inactive components); its pairs are only measured, never compared. */
const DISABLED_EXEMPT: readonly string[] = [
  "dark: status-disabled-fg on status-disabled-bg over background",
  "dark: status-disabled-fg on status-disabled-bg over card",
  "light: status-disabled-fg on status-disabled-bg over background",
  "light: status-disabled-fg on status-disabled-bg over card",
];

test("oklch ratio: black on white is 21:1 and #777 on white is 4.48:1 (the known WCAG values)", () => {
  assert.equal(contrastRatio(parseColor("oklch(0 0 0)"), parseColor("oklch(1 0 0)")), 21);
  assert.ok(Math.abs(contrastRatio(parseColor("#777"), parseColor("#ffffff")) - 4.478) < 0.005);
});

test("oklch ratio: a see-through colour is painted over its surface before it is measured", () => {
  const faint = compositeOver(parseColor("oklch(0 0 0 / 0.5)"), parseColor("oklch(1 0 0)"));
  // Browsers blend on the encoded values: half black over white is the mid-grey of encoded 0.5 (luminance 0.214), not the lighter mid-grey of linear light (0.5).
  assert.ok(Math.abs(contrastRatio(parseColor("#808080"), faint) - 1) < 0.01);
  assert.ok(Math.abs(contrastRatio(parseColor("oklch(0 0 0)"), faint) - 5.281) < 0.005);
  assert.throws(() => contrastRatio(parseColor("oklch(0 0 0 / 0.5)"), parseColor("oklch(1 0 0)")), /opaque/);
});

test("tokens: every pair resolves to a real colour in both themes (a renamed token cannot leave a pair unchecked)", () => {
  for (const theme of ["light", "dark"] as const) assert.ok(measure(theme).length >= PAIRS.length);
});

const belowAa = () => (["light", "dark"] as const).flatMap((theme) => measure(theme)).filter((result) => result.ratio < AA_TEXT && !DISABLED_EXEMPT.includes(result.id));

test("tokens: the text-on-background pairs below AA 4.5:1 are exactly the listed ones", () => {
  const failing = belowAa();
  assert.deepEqual(
    failing.map((result) => result.id).sort(),
    Object.keys(BELOW_AA_FLOOR).sort(),
    `Failing now:\n${failing.map((result) => `  ${result.id}  ${result.ratio.toFixed(3)}`).join("\n")}`,
  );
});

test("tokens: a listed below-AA pair does not get worse than its floor", () => {
  const worse = belowAa().filter((result) => result.ratio < (BELOW_AA_FLOOR[result.id] ?? 0));
  assert.deepEqual(
    worse.map((result) => `${result.id} ${result.ratio.toFixed(3)} < ${BELOW_AA_FLOOR[result.id]}`),
    [],
  );
});

test("tokens: every exempt disabled pair still exists", () => {
  const ids = new Set((["light", "dark"] as const).flatMap((theme) => measure(theme)).map((result) => result.id));
  assert.deepEqual(DISABLED_EXEMPT.filter((id) => !ids.has(id)), []);
});
