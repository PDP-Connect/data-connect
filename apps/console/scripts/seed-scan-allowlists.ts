// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Writes and prunes `src/app/scan-allowlists/<rule>/<area>.txt`.
 *
 *   node apps/console/scripts/seed-scan-allowlists.ts <rule> [<rule> ...]
 *     Run once when a rule is added, never to hide new debt: rewrites each named rule's lists from the
 *     files that break it today.
 *
 *   node apps/console/scripts/seed-scan-allowlists.ts --write [<rule> ...]
 *     Only removes: drops each listed file that is gone or no longer breaks the rule, lowers a shrink-only
 *     count that has gone down, and moves a line to the list of its own area. It never adds a file or
 *     raises a count. With no rule named it prunes every rule that has a list.
 *
 * Each rule is read from `src/app/scan-rules/<rule>.rule.ts` (`export const rule`).
 */

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALLOWLIST_DIR, areaOf, checkScanRule, readAllowlistEntries, REPO_ROOT, type ScanRule } from "../src/lib/source-scan.ts";

const args = process.argv.slice(2);
const write = args.includes("--write");
const names = args.filter((arg) => arg !== "--write");
if (names.length === 0 && !write) {
  console.error("usage: node apps/console/scripts/seed-scan-allowlists.ts [--write] <rule> [<rule> ...]");
  process.exit(2);
}

async function load(name: string): Promise<ScanRule> {
  const { rule } = (await import(`../src/app/scan-rules/${name}.rule.ts`)) as { rule: ScanRule };
  if (rule.rule !== name) throw new Error(`${name}.rule.ts names its rule "${rule.rule}"`);
  return rule;
}

/** One line per file; a shrink-only rule's line carries its count. */
function replaceLists(name: string, rule: ScanRule, files: ReadonlyMap<string, number>): number {
  const folder = join(REPO_ROOT, ALLOWLIST_DIR, name);
  rmSync(folder, { force: true, recursive: true });
  const byArea = new Map<string, string[]>();
  for (const [file, count] of files) {
    const area = areaOf(file);
    byArea.set(area, [...(byArea.get(area) ?? []), rule.ratchet ? `${file} ${count}` : file]);
  }
  if (byArea.size) mkdirSync(folder, { recursive: true });
  for (const [area, lines] of byArea) {
    const header = `# Files in ${area} that still break "${name}". Delete a line when its file is fixed; never add one.\n`;
    writeFileSync(join(folder, `${area}.txt`), `${header}${lines.sort().join("\n")}\n`);
  }
  return files.size;
}

async function seed(name: string): Promise<void> {
  const rule = await load(name);
  // With the folder cleared, `unlisted` is every file that breaks the rule and is not exempt.
  rmSync(join(REPO_ROOT, ALLOWLIST_DIR, name), { force: true, recursive: true });
  const files = new Map([...checkScanRule(rule).unlisted].map(([file, found]) => [file, found.length] as const));
  console.log(`${name}: ${replaceLists(name, rule, files)} files`);
}

async function prune(name: string): Promise<void> {
  const rule = await load(name);
  const listed = readAllowlistEntries(name);
  const { breaking } = checkScanRule(rule);
  const kept = new Map<string, number>();
  for (const [file, entry] of listed) {
    const found = breaking.get(file);
    if (!existsSync(join(REPO_ROOT, file)) || !found) continue;
    kept.set(file, entry.count === undefined ? found.length : Math.min(entry.count, found.length));
  }
  console.log(`${name}: ${kept.size} files kept, ${listed.size - kept.size} removed`);
  replaceLists(name, rule, kept);
}

void (async () => {
  if (write) {
    const all = names.length ? names : readdirSync(join(REPO_ROOT, ALLOWLIST_DIR), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    for (const name of all) await prune(name);
  } else {
    for (const name of names) await seed(name);
  }
})();
