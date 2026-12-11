// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads the console's page files the way the grammar checks need them (grammar.invariants.test.ts):
 * every `page.tsx`, the `.tsx` files each page reaches through its imports, and counts of the
 * things GRAMMAR.md says a page file must not do for itself. Source-level on purpose: it runs in
 * the unit tests, with no server and no browser.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const SRC = resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..");
export const APP = join(SRC, "app");
const TEST_FILE = /\.test\./;
const SOURCE_EXTENSION = /\.(?:ts|tsx|css)$/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Every page, as its path under `src/app` ("(console)/settings/page.tsx"). */
export function pages(): string[] {
  return walk(APP)
    .filter((path) => path.endsWith("/page.tsx"))
    .map((path) => relative(APP, path))
    .sort();
}

/** The shapes themselves and the shell: they draw the grammar, so they are not page content. */
const NOT_PAGE_CONTENT = /components\/(page-kinds|row|steps|record-row|state-mark|copy-field|recordroom-shell-with-palette|shell|server-unreachable|server-unreachable-view|live-provider|dashboard-palette-provider|command-palette|technical-details-link|server-unreachable-restart-button)\.tsx$/;

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return null;
  for (const candidate of [base, `${base}.tsx`, join(base, "index.tsx")]) {
    if (candidate.endsWith(".tsx") && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const IMPORT = /(?:import|export)\s[^"']*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

/** The `.tsx` files a page reaches inside `src`, the page itself first, as absolute paths. */
export function reach(page: string): string[] {
  const seen = new Set<string>();
  const stack = [join(APP, page)];
  while (stack.length) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(IMPORT)) {
      const next = resolveImport(file, match[1] ?? match[2] ?? "");
      if (next && !NOT_PAGE_CONTENT.test(next)) stack.push(next);
    }
  }
  return [...seen];
}

/** A technical page (the target of "Technical details") may fold raw answers; nothing else may. */
export function isTechnicalFile(file: string): boolean {
  return /\/technical\//.test(file) || /technical-page\.tsx$/.test(file) || /<TechnicalPage\b/.test(readFileSync(file, "utf8"));
}

const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;

/** The opening tags of one JSX element name, whole (they may span lines). */
function tags(source: string, name: string): string[] {
  return source.match(new RegExp(`<${name}\\b[^>]*>`, "g")) ?? [];
}

export const PATTERNS = {
  /** A margin, padding, gap or space utility: the page spacing itself. */
  ownSpacing: /\b(?:-?m[trblxy]?|p[trblxy]?|gap(?:-[xy])?|space-[xy])-(?:\d|\[|px\b)/g,
  /** A font size utility or a type-scale class: the page sizing its own type. */
  ownFontSize: /\btext-(?:\[\d+(?:\.\d+)?(?:px|rem)\]|\[length:[^\]]*\]|(?:xs|sm|base|lg|xl|2xl|3xl)\b)|\bpdpp-(?:heading|title|caption|body|display|lede|eyebrow)\b/g,
  /** A list drawn without Row: a divided list, a table, the old DataList, the old source row. */
  listWithoutRow: /\bdivide-y\b|<table\b|<Table\b|<DataList\b|\brr-s-row\b/g,
  fold: /<details\b/g,
  /** A text node that starts with "!" (a typed warning mark). */
  bang: />\s*!\s|aria-label="Needs attention">!/g,
  /** An emoji in the source: emoji presentation, the U+1Fxxx planes, or the warning sign. */
  emoji: /\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]|\u26A0/gu,
} as const;

/**
 * Filled buttons: the grammar's `Button` with `tone="filled"` (or no tone: it defaults to filled), a
 * `buttonClass` with tone "filled", and a brand `IcButton` with no variant. A tone chosen by an
 * expression that can be "filled" counts as one.
 */
export function filledButtons(source: string): number {
  const brand = tags(source, "IcButton").filter((tag) => !/\bvariant=/.test(tag) || /variant="(?:default|human)"/.test(tag)).length;
  const button = [...tags(source, "Button"), ...tags(source, "PendingButton")].filter((tag) => !/\btone=/.test(tag) || /\btone=(?:"filled"|\{[^}]*"filled")/.test(tag)).length;
  return brand + button + count(source, /buttonClass\(\{[^)]*\btone: [^,}]*"filled"/g);
}

export type PageCounts = {
  ownSpacing: number;
  ownFontSize: number;
  listWithoutRow: number;
  fold: number;
  filledButtons: number;
};

/** What one page and the files it reaches do for themselves. Folds on technical files do not count. */
export function pageCounts(page: string): PageCounts {
  const totals: PageCounts = { filledButtons: 0, fold: 0, listWithoutRow: 0, ownFontSize: 0, ownSpacing: 0 };
  for (const file of reach(page)) {
    const source = readFileSync(file, "utf8");
    totals.ownSpacing += count(source, PATTERNS.ownSpacing);
    totals.ownFontSize += count(source, PATTERNS.ownFontSize);
    totals.listWithoutRow += count(source, PATTERNS.listWithoutRow);
    if (!isTechnicalFile(file)) totals.fold += count(source, PATTERNS.fold);
    totals.filledButtons += filledButtons(source);
  }
  return totals;
}

/** Whether the page is drawn by one of the four page kinds. */
export function usesPageKind(page: string): boolean {
  return reach(page).some((file) => /<(?:ListPage|ThingPage|TaskPage|CheckPage|TechnicalPage|DocumentPage)\b/.test(readFileSync(file, "utf8")));
}

/** Every `.tsx` file under `src/app` that is not a test. */
export function appFiles(): string[] {
  return walk(APP).filter((path) => path.endsWith(".tsx") && !/\.test\./.test(path));
}

/** The console's authored TS, TSX and CSS, excluding test and generated files. */
export function sourceFiles(): string[] {
  return walk(SRC).filter((path) => SOURCE_EXTENSION.test(path) && !TEST_FILE.test(path));
}
