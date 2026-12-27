// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One scanner for the console's source rules (see `apps/console/GRAMMAR.md`).
 *
 * A rule names the files it reads and what in a file breaks it. Files that
 * still break a rule are listed in `src/app/scan-allowlists/<rule>/<area>.txt`,
 * one repo-relative path per line (`#` starts a comment). Each area has its own
 * file, so two people moving call sites in two areas never edit the same list.
 *
 * `defineScanRule` registers two tests:
 *   1. every file that breaks the rule is exempt or listed;
 *   2. every listed file that exists sits in the list of its own area.
 * A listed file that is fixed or gone is not a failure: `node apps/console/scripts/seed-scan-allowlists.ts
 * --write` removes its line (it only ever removes, never adds). An empty or missing rule folder means no debt.
 *
 * A rule may declare `ratchet: "shrink-only"`: its list is layout debt that shrinks as areas move. Each line
 * then carries how many things break in that file (`<path> <count>`); a file that breaks in more places than
 * listed fails, and one that breaks in fewer is lowered by `--write`. The close-out check that every list is
 * empty skips such rules.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const ALLOWLIST_DIR = "apps/console/src/app/scan-allowlists";

const C = "apps/console/src/app/(console)/";

/**
 * Areas are folders. The longest matching prefix decides a file's area; a file
 * under no prefix is an error, so a rule cannot scan a file no area owns.
 */
export const AREA_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  "apps-connect": [`${C}apps/`, `${C}connect-an-app/`, `${C}connect/`, "apps/console/src/app/"],
  "ask-devices": [
    `${C}chat/`,
    `${C}device-exporters/`,
    `${C}event-subscriptions/`,
    `${C}webhooks/`,
    "apps/console/src/components/",
    "apps/console/src/lib/ask/",
  ],
  "home-components": [C, "apps/console/src/app/design-system/"],
  lib: [`${C}lib/`, "apps/console/src/"],
  "records-activity": [`${C}activity/`, `${C}data-sources/`, `${C}explore/`, `${C}search/`],
  "settings-deployment": [`${C}deployment/`, `${C}server-checks/`, `${C}settings/`],
  sources: [`${C}sources/`],
  "syncs-history": [`${C}history/`, `${C}schedules/`, `${C}sync-history/`, `${C}syncs/`],
  "vendor-server": ["apps/console/src/styles/", "reference-implementation/", "packages/"],
};

export const AREAS = Object.keys(AREA_PREFIXES).sort();

export function areaOf(file: string): string {
  let best: { area: string; length: number } | null = null;
  for (const [area, prefixes] of Object.entries(AREA_PREFIXES)) {
    for (const prefix of prefixes) {
      if (file.startsWith(prefix) && (!best || prefix.length > best.length)) best = { area, length: prefix.length };
    }
  }
  if (!best) throw new Error(`${file} is in no area; add its folder to AREA_PREFIXES in apps/console/src/lib/source-scan.ts`);
  return best.area;
}

export interface ScanRule {
  /** Folder name under `scan-allowlists/`, and the test title prefix. */
  readonly rule: string;
  /** Repo-relative files or folders the rule reads. */
  readonly scope: readonly string[];
  /** File endings read. Default: `.ts` and `.tsx`. */
  readonly extensions?: readonly string[];
  /** Each way `source` breaks the rule, as a short line a person can find (a quoted snippet). None means clean. */
  readonly violations: (source: string, file: string) => readonly string[];
  /** Violations still reported in files listed for older debt. */
  readonly violationsInAllowlistedFile?: ScanRule["violations"];
  /** Files that may break the rule for good, each with the reason (the home itself, a fixture). */
  readonly exempt?: Readonly<Record<string, string>>;
  /** Layout debt that only shrinks: each listed line carries its count, and more breaks than listed fails. */
  readonly ratchet?: "shrink-only";
}

export interface ScanResult {
  /** Files with findings the allowlist and exemptions do not cover: file -> what breaks it. */
  readonly unlisted: ReadonlyMap<string, readonly string[]>;
  /** Listed files that break the rule in more places than their listed count (a `ratchet` rule only): file -> was, now and what breaks. */
  readonly grown: ReadonlyMap<string, { readonly was: number; readonly found: readonly string[] }>;
  /** Every file that breaks the rule, listed or not (exempt files included): file -> what breaks it. */
  readonly breaking: ReadonlyMap<string, readonly string[]>;
  /** Listed files that no longer break the rule. `--write` removes them; they are not a failure. */
  readonly stale: readonly string[];
  /** Listed files that do not exist. `--write` removes them; they are not a failure. */
  readonly gone: readonly string[];
  /** Listed files that exist and sit in another area's list. */
  readonly misplaced: readonly string[];
  /** Exempt files that do not exist. */
  readonly missingExempt: readonly string[];
  /** Every file read, repo-relative. */
  readonly scanned: readonly string[];
}

const SKIP_DIR = new Set(["node_modules", ".next", "dist", "build", "coverage", "test-results", "fixtures", "__fixtures__"]);
/**
 * Invented questions and answers for scoring a model. The app never shows them: `not-in-app.test.ts` in this folder fails
 * when an ordinary import outside it names it or a file inside it.
 */
const SCORE_DIR = join(REPO_ROOT, "apps/console/src/lib/ask/eval");
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.test-d\.ts$/;

function toRepoPath(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

function walk(absolute: string, out: string[]): void {
  if (!existsSync(absolute)) return;
  if (statSync(absolute).isFile()) {
    out.push(absolute);
    return;
  }
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIR.has(entry.name) && entry.name !== "test" && entry.name !== "scan-allowlists" && entry.name !== "scan-rules" && join(absolute, entry.name) !== SCORE_DIR) walk(join(absolute, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(absolute, entry.name));
    }
  }
}

/** The authored, non-test files a rule reads, repo-relative and sorted. */
export function scopeFiles(rule: Pick<ScanRule, "scope" | "extensions">, root = REPO_ROOT): string[] {
  const extensions = rule.extensions ?? [".ts", ".tsx"];
  const found: string[] = [];
  for (const entry of rule.scope) walk(join(root, entry), found);
  const files = found
    .map((absolute) => toRepoPath(root, absolute))
    .filter((file) => extensions.some((extension) => file.endsWith(extension)) && !TEST_FILE.test(file) && !file.endsWith(".d.ts"));
  return [...new Set(files)].sort();
}

export interface AllowlistEntry {
  readonly area: string;
  /** How many things break in the file when the list was written (a `ratchet` rule's lists only). */
  readonly count?: number;
}

/** Listed paths for one rule, with their area and count. Duplicate listings throw. */
export function readAllowlistEntries(rule: string, root = REPO_ROOT): Map<string, AllowlistEntry> {
  const folder = join(root, ALLOWLIST_DIR, rule);
  const listed = new Map<string, AllowlistEntry>();
  if (!existsSync(folder)) return listed;
  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith(".txt")) continue;
    const area = name.slice(0, -".txt".length);
    if (!AREAS.includes(area)) throw new Error(`${ALLOWLIST_DIR}/${rule}/${name}: "${area}" is not an area (${AREAS.join(", ")})`);
    for (const line of readFileSync(join(folder, name), "utf8").split("\n")) {
      const [path, count, ...rest] = line.replace(/#.*$/, "").trim().split(/\s+/);
      if (!path) continue;
      if (rest.length || (count !== undefined && !/^\d+$/.test(count))) throw new Error(`${name}: "${line.trim()}" is not "<path>" or "<path> <count>"`);
      const earlier = listed.get(path);
      if (earlier) throw new Error(`${path} is listed twice for ${rule} (${earlier.area}.txt and ${name})`);
      listed.set(path, count === undefined ? { area } : { area, count: Number(count) });
    }
  }
  return listed;
}

/** Listed paths for one rule: path -> the area file that lists it. Duplicate listings throw. */
export function readAllowlist(rule: string, root = REPO_ROOT): Map<string, string> {
  return new Map([...readAllowlistEntries(rule, root)].map(([path, entry]) => [path, entry.area]));
}

/** Every non-comment line in every allowlist, as `<rule>/<area>.txt: <path>`, except the rules named in `skip`. */
export function allowlistEntries(root = REPO_ROOT, skip: ReadonlySet<string> = new Set()): string[] {
  const top = join(root, ALLOWLIST_DIR);
  if (!existsSync(top)) return [];
  const entries: string[] = [];
  for (const rule of readdirSync(top, { withFileTypes: true })) {
    if (!rule.isDirectory() || skip.has(rule.name)) continue;
    for (const [path, area] of readAllowlist(rule.name, root)) entries.push(`${rule.name}/${area}.txt: ${path}`);
  }
  return entries.sort();
}

export function checkScanRule(rule: ScanRule, root = REPO_ROOT): ScanResult {
  const exempt = rule.exempt ?? {};
  const listed = readAllowlistEntries(rule.rule, root);
  const scanned = scopeFiles(rule, root);
  const breaking = new Map<string, readonly string[]>();
  const unlisted = new Map<string, readonly string[]>();
  for (const file of scanned) {
    const source = readFileSync(join(root, file), "utf8");
    const found = rule.violations(source, file);
    if (found.length) breaking.set(file, found);
    if (file in exempt) continue;
    const uncovered = listed.has(file) ? rule.violationsInAllowlistedFile?.(source, file) : found;
    if (uncovered?.length) unlisted.set(file, uncovered);
  }
  const grown = new Map<string, { was: number; found: readonly string[] }>();
  if (rule.ratchet) {
    for (const [file, found] of breaking) {
      const entry = listed.get(file);
      if (!entry || file in exempt) continue;
      if (entry.count === undefined) throw new Error(`${file} is listed for ${rule.rule} without a count; a shrink-only list reads "<path> <count>"`);
      if (found.length > entry.count) grown.set(file, { found, was: entry.count });
    }
  }
  const stale = [...listed.keys()].filter((file) => existsSync(join(root, file)) && !breaking.has(file)).sort();
  const gone = [...listed.keys()].filter((file) => !existsSync(join(root, file))).sort();
  const misplaced = [...listed]
    .filter(([file, entry]) => existsSync(join(root, file)) && areaOf(file) !== entry.area)
    .map(([file, entry]) => `${file} (listed in ${entry.area}.txt, belongs in ${areaOf(file)}.txt)`)
    .sort();
  const missingExempt = Object.keys(exempt)
    .filter((file) => !existsSync(join(root, file)))
    .sort();
  return { breaking, gone, grown, missingExempt, misplaced, scanned, stale, unlisted };
}

/** Registers the rule's tests (see the file comment). */
export function defineScanRule(rule: ScanRule, root = REPO_ROOT): void {
  const result = () => checkScanRule(rule, root);

  test(`source: ${rule.rule}: every file that breaks the rule uses its home instead`, () => {
    const { unlisted, grown, scanned } = result();
    assert.ok(scanned.length > 0, `${rule.rule} read no files; check its scope`);
    const lines = [
      ...[...unlisted].map(([file, found]) => `  ${file}\n${found.map((item) => `      ${item}`).join("\n")}`),
      ...[...grown].map(([file, { was, found }]) => `  ${file} (listed at ${was}, now ${found.length})\n${found.map((item) => `      ${item}`).join("\n")}`),
    ];
    assert.equal(lines.length, 0, `${rule.rule} is broken in:\n${lines.join("\n")}\nMove these to the home named in apps/console/GRAMMAR.md.`);
  });

  test(`source: ${rule.rule}: listed files that exist, and exempt files, are each in their own area’s list`, () => {
    const { misplaced, missingExempt } = result();
    assert.deepEqual([...misplaced, ...missingExempt.map((file) => `${file} (exempt, no such file)`)], []);
  });
}

/**
 * The source with comments blanked and string and template contents kept, so
 * a rule matches code and copy but not prose about it. Line numbers are kept.
 * Not a parser: a `//` inside a regex literal can end a line early, and a
 * stray quote (JSX text "Don't") is read as a string to the end of its line.
 */
export function withoutComments(source: string): string {
  let out = "";
  let quote: string | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string;
    const next = source[index + 1];
    if (quote) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        index += 1;
      } else if (char === quote || (char === "\n" && quote !== "`")) {
        // A quote or apostrophe in JSX text or a regex opens no string past its own line.
        quote = null;
      }
    } else if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end - 1;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/g, " ");
      index = stop - 1;
    } else {
      if (char === '"' || char === "'" || char === "`") quote = char;
      out += char;
    }
  }
  return out;
}

/** Each match of `pattern` (global) in `source`, as `line N: <text>`. */
export function matchLines(source: string, pattern: RegExp): string[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const found: string[] = [];
  for (const match of source.matchAll(new RegExp(pattern.source, flags))) {
    const line = source.slice(0, match.index).split("\n").length;
    found.push(`line ${line}: ${match[0].trim().slice(0, 80)}`);
  }
  return found;
}
