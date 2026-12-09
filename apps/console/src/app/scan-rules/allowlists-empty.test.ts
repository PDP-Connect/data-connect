// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { allowlistEntries, type ScanRule } from "../../lib/source-scan.ts";

/** Off while the area sweeps move call sites; the last structural change turns it on for good. */
const ENFORCE = false;

/** Rules that declare `ratchet: "shrink-only"` are layout debt that shrinks as areas move; they are outside the close-out. */
async function shrinkOnlyRules(): Promise<Set<string>> {
  const here = dirname(fileURLToPath(import.meta.url));
  const names = new Set<string>();
  for (const file of readdirSync(here).filter((name) => name.endsWith(".rule.ts"))) {
    const { rule } = (await import(join(here, file))) as { rule: ScanRule };
    if (rule.ratchet === "shrink-only") names.add(rule.rule);
  }
  return names;
}

test("source: every scan allowlist is empty", { skip: ENFORCE ? false : "turned on once the area sweeps finish" }, async () => {
  assert.deepEqual(allowlistEntries(undefined, await shrinkOnlyRules()), [], "A rule's debt is paid only when its scan-allowlists folder is empty.");
});

test("source: the shrink-only rules are the page rules, and their lists are not counted as debt", async () => {
  const names = await shrinkOnlyRules();
  assert.deepEqual([...names].sort(), ["page-filled-buttons", "page-fold", "page-font-size", "page-list-row", "page-spacing"]);
  assert.ok(!allowlistEntries(undefined, names).some((entry) => entry.startsWith("page-")));
});
