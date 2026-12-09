// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/**
 * Design ruling: a page never sends the person to look at another page for the step ("See <source> for the next step").
 * The step is a button on the page itself. The ruling asks for a scan of the whole console, so this reads every source
 * file of it, including the tests' own fixtures; it skips only itself.
 */
const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SENDS_ELSEWHERE = /\bSee\b[^"'`\n]{0,80}\bfor the next step\b/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === ".next") return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.(?:ts|tsx)$/u.test(entry.name) ? [path] : [];
  });
}

test("no text in the console sends the person to another page for the next step", () => {
  const files = sources(ROOT);
  assert.ok(files.length > 100, "the scan reached the console's files");
  const hits = files.filter((file) => file !== SELF && SENDS_ELSEWHERE.test(readFileSync(file, "utf8"))).map((file) => file.slice(ROOT.length));
  assert.deepEqual(hits, []);
});
