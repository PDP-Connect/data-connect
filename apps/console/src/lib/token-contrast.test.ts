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
  // Secondary text on every opaque surface.
  ...["background", "card", "popover", "secondary", "sidebar"].flatMap((surface) => [pair("muted-foreground", surface), pair("foreground-faint", surface)]),
  // Status, callout and authorship chips: text over its own see-through fill.
  ...["success", "progress", "warning", "danger", "neutral"].map((kind) => pair(`status-${kind}-fg`, `status-${kind}-bg`, PAGE_SURFACES)),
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
 * Pairs below AA 4.5:1 that people read, each with the ratio it has now
 * (rounded down to 0.01). None today: the strong-accent fill (primary-emphasis)
 * with its three label colours and the disabled chip colours were removed
 * instead of recoloured, because no stylesheet or component drew any of them.
 * A new failure fails the test. A pair listed here may not get worse than its
 * floor, and when its colour is fixed its line is deleted in the same change.
 */
const BELOW_AA_FLOOR: Readonly<Record<string, number>> = {};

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

const belowAa = () => (["light", "dark"] as const).flatMap((theme) => measure(theme)).filter((result) => result.ratio < AA_TEXT);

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

// ─── Controls and links the person must be able to find (sweep D rows 148, 42, 128) ───────────────
// The thresholds are WCAG's own: 3:1 for the edge or fill that marks a control (1.4.11 non-text
// contrast) and 4.5:1 for link text (1.4.3). The colours are read from the rules that paint the
// controls, so a rule that goes back to a divider colour fails here, not in a screenshot.
const AA_CONTROL = 3;
const GRAMMAR = "apps/console/src/styles/grammar.css";
const HOSTED_UI = "reference-implementation/server/hosted-ui.ts";
const CONTROL_SURFACES = ["background", "card", "popover"] as const;

/** The last `var(--token)` in `property` of the rule whose selector is exactly `selector`; fails when there is no such rule or property. */
function paintedWith(css: string, selector: string, property: string): string {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rule = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "m").exec(stripped);
  assert.ok(rule, `no rule for ${selector}`);
  const declaration = new RegExp(`(?:^|;|\\s)${property}\\s*:\\s*([^;]+);`).exec(rule[1] as string);
  assert.ok(declaration, `${selector} sets no ${property}`);
  const tokens = [...(declaration[1] as string).matchAll(/var\(--([a-z0-9-]+)/g)].map((match) => match[1] as string);
  assert.ok(tokens.length > 0, `${selector} ${property} names no colour token`);
  return tokens.at(-1) as string;
}

const atLeast = (results: readonly PairResult[], floor: number) =>
  results.filter((result) => result.ratio < floor).map((result) => `${result.id} ${result.ratio.toFixed(2)} < ${floor}`);

test("controls: an off switch's edge reaches 3:1 on the page, card and popover in both themes", () => {
  const edge = paintedWith(read(GRAMMAR), ".rr-g-switch", "border");
  const results = (["light", "dark"] as const).flatMap((theme) => measure(theme, CONTROL_SURFACES.map((surface) => pair(edge, surface))));
  assert.deepEqual(atLeast(results, AA_CONTROL), []);
});

test("controls: an off switch's knob reaches 3:1 on its track in both themes", () => {
  const knob = paintedWith(read(GRAMMAR), '.rr-g-switch:not([aria-checked="true"])::after', "background");
  const track = paintedWith(read(GRAMMAR), ".rr-g-switch", "background");
  assert.deepEqual(atLeast((["light", "dark"] as const).flatMap((theme) => measure(theme, [pair(knob, track)])), AA_CONTROL), []);
});

test("controls: an unchosen radio's edge reaches 3:1 on the page, card and popover in both themes", () => {
  const edge = paintedWith(read(GRAMMAR), '.rr-g-check input[type="radio"]', "border");
  const results = (["light", "dark"] as const).flatMap((theme) => measure(theme, CONTROL_SURFACES.map((surface) => pair(edge, surface))));
  assert.deepEqual(atLeast(results, AA_CONTROL), []);
});

test("links: the link colour, and the one the approval pages' disclosure links take, reach 4.5:1 on every surface in both themes", () => {
  const linkTokens = new Set([
    paintedWith(read(GRAMMAR), ".rr-g-inline", "color"),
    paintedWith(read(HOSTED_UI), ".hosted-ui-console-page .hosted-ui-details > summary", "color"),
  ]);
  const results = (["light", "dark"] as const).flatMap((theme) =>
    measure(theme, [...linkTokens].flatMap((link) => ["background", "card", "popover", "muted"].map((surface) => pair(link, surface)))),
  );
  assert.deepEqual(atLeast(results, AA_TEXT), []);
  assert.deepEqual([...linkTokens], ["primary"], "a link is drawn in the one link colour, not the muted text colour of a disabled line");
});

const STREAM = "apps/console/src/app/(console)/syncs/[runId]/stream/stream.css";
const CONNECTOR_ICON = "reference-implementation/vendor/brand-react/src/connector-icon.css";

test("controls: the sign-in helper's Stop and Try again outlines are visible in dark", () => {
  const css = read(STREAM);
  const edges = [".pdpp-stream-control-button", ".pdpp-stream-notice-button"].map((selector) =>
    paintedWith(css, selector, "border"),
  );
  assert.deepEqual(atLeast(measure("dark", edges.map((edge) => pair(edge, "background"))), AA_CONTROL), []);
});

test("connector tiles: the darkest possible brand colour and the logo outline stay visible in dark", () => {
  const css = read(CONNECTOR_ICON);
  const letter = ".pdpp-connector-icon--letter";
  const mix = /\.pdpp-connector-icon--letter \{[^}]*color-mix\(in srgb, var\(--connector-letter-brand, var\(--foreground\)\), white (\d+)%\)/.exec(css);
  assert.ok(mix?.[1], "the dark letter tile mixes a fixed share of white into the brand colour");
  // Black gives the minimum in every channel. All accepted brand colours are opaque sRGB hex.
  const darkestTile = compositeOver({ ...parseColor("#fff"), a: Number(mix[1]) / 100 }, parseColor("#000"));
  const tokens = effectiveTokens("dark");
  assert.ok(contrastRatio(resolveColor(tokens, paintedWith(css, letter, "color")), darkestTile) >= AA_TEXT);
  for (const surface of CONTROL_SURFACES) {
    assert.ok(contrastRatio(darkestTile, resolveColor(tokens, surface)) >= AA_CONTROL, surface);
  }
  const logoRule = /\.pdpp-connector-icon--branded \{[^}]*outline:\s*1px solid light-dark\(transparent, var\(--([a-z-]+)/.exec(css);
  assert.ok(logoRule?.[1]);
  assert.deepEqual(atLeast(measure("dark", CONTROL_SURFACES.map((surface) => pair(logoRule[1] as string, surface))), AA_CONTROL), []);
});

test("controls: signed-out fields and the technical copy row have visible outlines in dark", () => {
  const hostedField = paintedWith(read(HOSTED_UI), ".hosted-ui-field input", "border-color");
  const copyRow = paintedWith(
    read("reference-implementation/vendor/brand-react/src/components.css"),
    '[data-theme="dark"] :is(.rr-copy-row__cmd, .rr-copy-row__btn)',
    "border-color",
  );
  const results = measure("dark", [hostedField, copyRow].flatMap((edge) =>
    CONTROL_SURFACES.map((surface) => pair(edge, surface)),
  ));
  assert.deepEqual(atLeast(results, AA_CONTROL), []);
});
