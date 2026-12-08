// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Writes `src/app/scan-allowlists/<rule>/<area>.txt` from the files that break
 * each named rule today. Run once when a rule is added, never to hide new debt:
 *
 *   node apps/console/scripts/seed-scan-allowlists.ts <rule> [<rule> ...]
 *
 * Each rule is read from `src/app/scan-rules/<rule>.rule.ts` (`export const rule`).
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALLOWLIST_DIR, areaOf, checkScanRule, REPO_ROOT, type ScanRule } from "../src/lib/source-scan.ts";

const names = process.argv.slice(2);
if (names.length === 0) {
  console.error("usage: node apps/console/scripts/seed-scan-allowlists.ts <rule> [<rule> ...]");
  process.exit(2);
}

async function seed(name: string): Promise<void> {
  const { rule } = (await import(`../src/app/scan-rules/${name}.rule.ts`)) as { rule: ScanRule };
  if (rule.rule !== name) throw new Error(`${name}.rule.ts names its rule "${rule.rule}"`);
  const folder = join(REPO_ROOT, ALLOWLIST_DIR, name);
  rmSync(folder, { force: true, recursive: true });
  const byArea = new Map<string, string[]>();
  for (const file of checkScanRule(rule).unlisted.keys()) {
    const area = areaOf(file);
    byArea.set(area, [...(byArea.get(area) ?? []), file]);
  }
  if (byArea.size) mkdirSync(folder, { recursive: true });
  for (const [area, files] of byArea) {
    const header = `# Files in ${area} that still break "${name}". Delete a line when its file is fixed; never add one.\n`;
    writeFileSync(join(folder, `${area}.txt`), `${header}${files.sort().join("\n")}\n`);
  }
  const total = [...byArea.values()].reduce((sum, files) => sum + files.length, 0);
  console.log(`${name}: ${total} files in ${byArea.size} areas`);
}

void (async () => {
  for (const name of names) await seed(name);
})();
