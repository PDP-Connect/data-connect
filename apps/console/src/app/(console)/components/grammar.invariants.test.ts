// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The grammar stays (GRAMMAR.md). Pages used to size and space themselves, so the look reached a
 * few of them. These checks fail when a page goes back to doing that:
 *
 * - every page is drawn by a page kind (ListPage, ThingPage, TaskPage, CheckPage), or is named
 *   below as exempt (with why) or as not yet moved;
 * - a moved page's own file sets no margin, no font size and no head of its own;
 * - nothing anywhere types a "!" before words or puts an emoji in the page;
 * - what a page reaches does not add margins, font sizes, lists without Row, folds outside the
 *   technical pages, or filled buttons. Where pages still do, the count is written down per page
 *   and may only go down (a ratchet): raise none of them; lower one when you move that page.
 *
 * Mechanical checks of the drawn page (button heights, row heights, the page margin) belong to the
 * scenes tool: see CHECKS-FOR-SCENES in the grammar report.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import {
  forEachChild,
  isJsxAttribute,
  isJsxExpression,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isStringLiteral,
  ScriptKind,
  ScriptTarget,
  createSourceFile,
  type Node,
} from "typescript";
import { APP, SRC, appFiles, PATTERNS, pageCounts, pages, sourceFiles, usesPageKind } from "./grammar-source.ts";

/** Pages no kind draws, and why. */
const EXEMPT: Record<string, string> = {
  "(console)/connect/static-secret/[connectorId]/status/[connectionId]/page.tsx": "redirect",
  "(console)/grants/bootstrap/page.tsx": "redirect",
  "(console)/sources/deployment/page.tsx": "redirect",
  "(console)/sources/schedules/page.tsx": "redirect",
  "(console)/sources/stream-playground/page.tsx": "redirect",
  "(console)/stream-playground/page.tsx": "developer playground for the remote browser surface",
  "(console)/syncs/[runId]/stream/page.tsx": "live remote browser of a running sync: a full-bleed tool surface",
  "(console)/grants/request/page.tsx": "operator workbench with several forms, not a person's task",
};

/** Pages not moved onto a kind yet. Remove a page from here when it moves; never add one. */
const NOT_YET_MOVED = new Set<string>([
]);

/** The one inline code sample whose size must remain proportional to surrounding prose. */
const FONT_SIZE_EXCEPTIONS: Record<string, string> = {
  "components/ask/answer-markdown.tsx": "Markdown code keeps its relative size within the answer text",
};

/** Static inline styles required by the sample page, image renderer, or offscreen canvas. */
const INLINE_STYLE_EXCEPTIONS: Record<string, string> = {
  "app/design-system/page.tsx": "The page demonstrates the design system with its own illustrative styles",
  "app/apple-icon.tsx": "Satori needs inline layout styles to render the app icon",
  "app/(console)/syncs/[runId]/stream/stream-viewer.tsx": "The hidden editor and canvas need fixed positioning and intrinsic sizing",
  "app/(console)/audit/[traceId]/page.tsx": "Trace tables and pivots retain tokenized inline layout properties",
  "app/(console)/audit/technical-page.tsx": "Trace cards and pagination retain structural inline geometry",
  "app/(console)/components/connector-summary-page.tsx": "The shared pager and failure banner retain tokenized layout properties",
  "components/ask/ask-thread.tsx": "The message scroll target uses a tokenized browser scroll offset",
};

function staticInlineStyleLines(file: string, source: string): number[] {
  const parsed = createSourceFile(file, source, ScriptTarget.Latest, true, ScriptKind.TSX);
  const lines: number[] = [];
  const visit = (node: Node) => {
    if (
      isJsxAttribute(node) &&
      node.name.getText(parsed) === "style" &&
      node.initializer &&
      isJsxExpression(node.initializer) &&
      node.initializer.expression &&
      isObjectLiteralExpression(node.initializer.expression)
    ) {
      const hasStaticValues = node.initializer.expression.properties.some(
        (property) =>
          isPropertyAssignment(property) &&
          (isStringLiteral(property.initializer) || isNumericLiteral(property.initializer)),
      );
      if (hasStaticValues) {
        lines.push(parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1);
      }
    }
    forEachChild(node, visit);
  };
  visit(parsed);
  return lines;
}

/**
 * What each page and the files it reaches still do for themselves today:
 * [own spacing utilities, own font sizes, lists without Row, folds outside technical pages, filled buttons].
 * The ratchet: a count may go down, never up. A page missing here has a budget of zero for all five.
 */
const BUDGET: Record<string, readonly [number, number, number, number, number]> = {
  // Accepted Privacy proposal: storage and network details are one step away in native disclosures.
  "(console)/privacy/page.tsx": [0, 0, 0, 1, 0],
  // First-answer brief B: embeds the existing remote-access component; its inherited counts are recorded here.
  // Chat embeds its own thread, record sheet and model settings (not yet drawn from shapes); the counts are what they hold today.
  "(console)/chat/page.tsx": [94, 35, 0, 5, 0],
  "(console)/connect/page.tsx": [115, 25, 0, 0, 24],
  // The page now reaches the shared outage component as well as its own timeline panels.
  "(console)/audit/[traceId]/page.tsx": [18, 8, 1, 0, 0],
  "(console)/audit/day/page.tsx": [4, 0, 1, 0, 1],
  "(console)/audit/page.tsx": [8, 0, 0, 0, 1],
  "(console)/audit/technical/page.tsx": [11, 4, 1, 0, 1],
  "(console)/connect/browser-session/[connectorId]/launch/page.tsx": [8, 6, 0, 1, 1],
  "(console)/connect/browser-session/[connectorId]/page.tsx": [22, 14, 0, 2, 1],
  "(console)/connect/manual-upload/[connectorId]/page.tsx": [44, 24, 0, 2, 2],
  "(console)/connect/provider-auth/[connectorId]/page.tsx": [8, 6, 0, 1, 1],
  "(console)/connect/static-secret/[connectorId]/page.tsx": [22, 14, 0, 2, 1],
  "(console)/connect/status/[connectionId]/page.tsx": [10, 6, 0, 1, 2],
  "(console)/connect/technical/page.tsx": [38, 14, 3, 0, 1],
  "(console)/deployment/page.tsx": [5, 0, 1, 2, 0],
  "(console)/deployment/provider-apps/page.tsx": [1, 0, 0, 0, 0],
  "(console)/deployment/technical/page.tsx": [41, 10, 2, 1, 3],
  "(console)/deployment/tokens/page.tsx": [1, 0, 0, 0, 5],
  "(console)/deployment/tokens/technical/page.tsx": [40, 19, 0, 0, 0],
  "(console)/device-exporters/page.tsx": [47, 26, 0, 0, 1],
  "(console)/event-subscriptions/[subscriptionId]/page.tsx": [1, 0, 0, 0, 1],
  "(console)/event-subscriptions/page.tsx": [1, 0, 0, 0, 1],
  "(console)/explore/page.tsx": [2, 0, 0, 6, 0],
  "(console)/grants/[grantId]/page.tsx": [10, 0, 0, 0, 2],
  "(console)/grants/[grantId]/technical/page.tsx": [3, 0, 0, 0, 0],
  "(console)/grants/approvals/[approvalId]/page.tsx": [24, 10, 0, 0, 2],
  "(console)/grants/packages/[packageId]/page.tsx": [25, 10, 2, 1, 0],
  "(console)/grants/packages/page.tsx": [5, 3, 1, 0, 0],
  "(console)/grants/page.tsx": [9, 1, 0, 0, 2],
  "(console)/grants/request/page.tsx": [37, 23, 0, 3, 2],
  "(console)/grants/technical/page.tsx": [35, 4, 1, 0, 0],
  "(console)/notifications/page.tsx": [42, 10, 2, 1, 3],
  "(console)/page.tsx": [24, 0, 1, 0, 3],
  "(console)/schedules/page.tsx": [34, 12, 0, 1, 1],
  "(console)/search/page.tsx": [10, 11, 1, 0, 0],
  "(console)/settings/packages/page.tsx": [3, 0, 0, 0, 0],
  "(console)/settings/page.tsx": [18, 13, 0, 0, 2],
  "(console)/settings/remote-access/page.tsx": [113, 25, 0, 0, 23],
  "(console)/settings/sign-in/page.tsx": [15, 6, 0, 0, 5],
  "(console)/settings/technical/page.tsx": [113, 25, 0, 0, 23],
  "(console)/sources/[connector]/[stream]/[recordKey]/page.tsx": [0, 0, 0, 2, 0],
  "(console)/sources/[connector]/[stream]/health/page.tsx": [6, 2, 0, 0, 0],
  "(console)/sources/[connector]/[stream]/page.tsx": [38, 15, 3, 0, 0],
  "(console)/sources/[connector]/page.tsx": [177, 160, 2, 12, 14],
  "(console)/sources/[connector]/technical/page.tsx": [177, 160, 2, 12, 14],
  "(console)/sources/add/[connector]/page.tsx": [17, 9, 0, 1, 2],
  "(console)/sources/add/page.tsx": [7, 0, 0, 0, 0],
  "(console)/sources/page.tsx": [2, 0, 0, 0, 9],
  "(console)/sources/technical/history/page.tsx": [19, 0, 1, 0, 2],
  "(console)/stream-playground/page.tsx": [53, 26, 0, 1, 8],
  "(console)/syncs/[runId]/page.tsx": [128, 63, 2, 3, 5],
  "(console)/syncs/[runId]/stream/page.tsx": [55, 29, 0, 1, 9],
  "(console)/syncs/[runId]/technical/page.tsx": [116, 57, 2, 1, 1],
  "(console)/syncs/day/page.tsx": [2, 0, 0, 0, 2],
  "(console)/syncs/page.tsx": [2, 0, 0, 0, 1],
  // Long kind descriptions expand with a button, leaving only the existing native disclosures.
  "consent/page.tsx": [2, 12, 0, 1, 2],
  "design-system/page.tsx": [0, 1, 1, 0, 7],
};

const KEYS = ["ownSpacing", "ownFontSize", "listWithoutRow", "fold", "filledButtons"] as const;

test("every page is drawn by a page kind, or is named as exempt or not yet moved", () => {
  const unnamed = pages().filter((page) => !usesPageKind(page) && !(page in EXEMPT) && !NOT_YET_MOVED.has(page));
  assert.deepEqual(unnamed, [], "draw these pages with ListPage, ThingPage, TaskPage or CheckPage");
});

test("the not-yet-moved list only shrinks: a page that now uses a kind leaves it", () => {
  const moved = [...NOT_YET_MOVED].filter((page) => usesPageKind(page));
  assert.deepEqual(moved, [], "these pages use a page kind now: remove them from NOT_YET_MOVED");
  const gone = [...NOT_YET_MOVED].filter((page) => !pages().includes(page));
  assert.deepEqual(gone, [], "these pages no longer exist: remove them from NOT_YET_MOVED");
});

/** Moved pages whose own file still holds drawn parts of its own, and why. Shrinks only. */
const PAGE_FILE_NOT_CLEAN: Record<string, string> = {
  "(console)/deployment/tokens/technical/page.tsx": "a technical page whose file holds its own panels (setup card, flow inspector); not split yet",
  "(console)/connect/technical/page.tsx": "a technical page whose file holds its own tables of clients and ids; not split yet",
  "(console)/grants/[grantId]/technical/page.tsx": "a technical page whose file holds its own record list; not split yet",
  "(console)/grants/technical/page.tsx": "a technical page whose file holds its own grant table; not split yet",
  "(console)/audit/[traceId]/page.tsx": "a technical page whose file holds its own timeline panels; not split yet",
  "(console)/grants/packages/[packageId]/page.tsx": "a developer page whose file holds its own package panels; not split yet",
  "(console)/grants/packages/page.tsx": "a developer page whose file holds its own package list; not split yet",
  "(console)/search/page.tsx": "the page file holds its own ID search form and result lists; not split yet",
  "(console)/sources/[connector]/[stream]/health/page.tsx": "the source mark and unavailable state set their own spacing",
  "(console)/sources/[connector]/[stream]/page.tsx": "the page file holds the record list and pager; not split yet",
};

test("a moved page's own file sets no margin, font size or head of its own", () => {
  const offenders: string[] = [];
  for (const page of pages().filter((page) => usesPageKind(page) && !page.startsWith("design-system/") && !(page in PAGE_FILE_NOT_CLEAN) && !(page in EXEMPT))) {
    const source = readFileSync(join(APP, page), "utf8");
    if ((source.match(PATTERNS.ownSpacing) ?? []).length) offenders.push(`${page}: margin, padding or gap utility`);
    if ((source.match(PATTERNS.ownFontSize) ?? []).length) offenders.push(`${page}: font size`);
    if (/<PageHeader\b|<h1\b|\bmax-w-\d|\bmx-auto\b/.test(source)) offenders.push(`${page}: its own head or page width`);
  }
  assert.deepEqual(offenders, []);
  const clean = Object.keys(PAGE_FILE_NOT_CLEAN).filter((page) => {
    const source = readFileSync(join(APP, page), "utf8");
    return !(source.match(PATTERNS.ownSpacing) ?? []).length && !(source.match(PATTERNS.ownFontSize) ?? []).length;
  });
  assert.deepEqual(clean, [], "these page files are clean now: remove them from PAGE_FILE_NOT_CLEAN");
});

test('no text starts with a typed "!" and no page carries an emoji', () => {
  const offenders: string[] = [];
  for (const file of appFiles()) {
    const source = readFileSync(file, "utf8");
    if ((source.match(PATTERNS.bang) ?? []).length) offenders.push(`${relative(APP, file)}: "!" before words (use StateMark)`);
    if ((source.match(PATTERNS.emoji) ?? []).length) offenders.push(`${relative(APP, file)}: emoji (use a line icon)`);
  }
  assert.deepEqual(offenders, []);
});

test("shared styles use text and color tokens; static inline styles have a named exception", () => {
  const offenders: string[] = [];
  const fontExceptionCounts = new Map<string, number>();
  for (const file of sourceFiles()) {
    const path = relative(SRC, file).replaceAll("\\", "/");
    const source = readFileSync(file, "utf8");
    if (file.endsWith(".tsx")) {
      for (const match of source.matchAll(/\btext-\[[^\]]+\]/g)) {
        if (path in FONT_SIZE_EXCEPTIONS && match[0] === "text-[0.9em]") {
          fontExceptionCounts.set(path, (fontExceptionCounts.get(path) ?? 0) + 1);
        } else {
          offenders.push(`${path}: ${match[0]} (use a shared text role)`);
        }
      }
      const colorLiterals = /\b(?:stopColor|stop-color|fill|stroke|color)=(["'])#[\da-f]{3,8}\1/gi;
      for (const match of source.matchAll(colorLiterals)) {
        offenders.push(`${path}: ${match[0]} (use a named color token)`);
      }
      const arbitraryHexColor = /\b(?:text|bg|border|fill|stroke)-\[\s*#[\da-f]{3,8}\s*\]/gi;
      for (const match of source.matchAll(arbitraryHexColor)) {
        offenders.push(`${path}: ${match[0]} (use a named color token)`);
      }
      for (const line of staticInlineStyleLines(file, source)) {
        if (!(path in INLINE_STYLE_EXCEPTIONS)) {
          offenders.push(`${path}:${line}: static inline style`);
        }
      }
    }
    const palette = /\b(?:text|bg|border|ring|fill|stroke)-(?:black|white|red|blue|green|yellow|orange|purple|pink|gray|slate|zinc|neutral|stone|amber|lime|emerald|teal|cyan|sky|indigo|violet|fuchsia|rose)(?:-\d{2,3})?(?:\/\d{1,3})?\b/g;
    for (const match of source.matchAll(palette)) {
      offenders.push(`${path}: ${match[0]} (use a semantic color token)`);
    }
    if (file.endsWith(".css")) {
      const hexColor = /(?:^|[;{])\s*[\w-]+\s*:[^;]*#[\da-f]{3,8}\b/gim;
      for (const match of source.matchAll(hexColor)) {
        offenders.push(`${path}: ${match[0].trim()} (use a named color token)`);
      }
      const rawFontSize = /(?:^|[;{])\s*font-size\s*:\s*\d+(?:\.\d+)?(?:px|rem)\b/gim;
      for (const match of source.matchAll(rawFontSize)) {
        offenders.push(`${path}: ${match[0].trim()} (use a shared text role)`);
      }
    }
  }
  assert.deepEqual([...fontExceptionCounts], [["components/ask/answer-markdown.tsx", 1]]);
  assert.deepEqual(offenders, []);
});

test("what each page reaches adds no more margins, font sizes, lists without Row, folds or filled buttons than its budget", () => {
  const over: string[] = [];
  const under: string[] = [];
  for (const page of pages()) {
    const counts = pageCounts(page);
    const budget = BUDGET[page] ?? [0, 0, 0, 0, 0];
    KEYS.forEach((key, index) => {
      const allowed = budget[index] ?? 0;
      if (counts[key] > allowed) over.push(`${page}: ${key} ${counts[key]} > ${allowed}`);
      if (counts[key] < allowed) under.push(`${page}: ${key} ${counts[key]} < ${allowed}`);
    });
  }
  assert.deepEqual(over, [], "a page drew something itself that a shape draws: use the shape");
  assert.deepEqual(under, [], "a page improved: lower its budget to the new count so it cannot slip back");
});

test("a page with no budget has at most one filled button and no fold", () => {
  const offenders = pages()
    .filter((page) => !(page in BUDGET))
    .flatMap((page) => {
      const counts = pageCounts(page);
      return [
        ...(counts.filledButtons > 1 ? [`${page}: ${counts.filledButtons} filled buttons`] : []),
        ...(counts.fold > 0 ? [`${page}: a fold outside Technical details`] : []),
      ];
    });
  assert.deepEqual(offenders, []);
});

/*
 * Tokens in two tiers (grammar-tokens.css): the scale holds raw values, each once; a role names
 * what a value is for and reads only the scale; the shapes (grammar.css) read only roles. So one
 * sheet that sets roles changes the look everywhere, and no shape holds a literal size or colour.
 */
test("the shapes read role tokens only, and roles read the scale only", () => {
  const styles = join(APP, "..", "styles");
  const tokens = readFileSync(join(styles, "grammar-tokens.css"), "utf8");
  const grammar = readFileSync(join(styles, "grammar.css"), "utf8");
  const declarations = [...tokens.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map((m) => ({ name: m[1]!, value: m[2]!.trim() }));
  const scale = new Set(declarations.filter((d) => /^--(?:scale|type|wght|measure|round|tracking)-/.test(d.name)).map((d) => d.name));
  const roles = declarations.filter((d) => !scale.has(d.name));
  const offenders: string[] = [];
  for (const d of declarations.filter((d) => scale.has(d.name))) if (/var\(/.test(d.value)) offenders.push(`scale ${d.name} reads another token`);
  for (const d of roles) {
    if (/\d(?:px|rem|em)\b|^\d+$/.test(d.value) && d.name !== "--leading-title") offenders.push(`role ${d.name} holds a raw value: ${d.value}`);
  }
  const body = grammar.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{/g, "{");
  for (const m of body.matchAll(/\b\d+(?:\.\d+)?(?:px|rem|em)\b|#[0-9a-f]{3,8}\b|\boklch\(|\brgba?\(|\bfont-weight:\s*\d/gi)) offenders.push(`grammar.css holds a literal: ${m[0]}`);
  for (const m of body.matchAll(/var\((--(?:scale|type|wght|measure|round|tracking)-[\w-]+)\)/g)) offenders.push(`grammar.css reads the scale directly: ${m[1]}`);
  assert.deepEqual(offenders, []);
});
