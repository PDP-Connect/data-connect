// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const consoleRoot = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(consoleRoot, "package.json"), "utf8"));
const testGlobs = [...packageJson.scripts.test.matchAll(/["']([^"']*\.test\.[^"']+)["']/g)].map((match) => match[1]);

function findTestFiles(directory = consoleRoot) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findTestFiles(path);
    return /\.test\.(?:[cm]?jsx?|tsx?)$/.test(entry.name) ? [relative(consoleRoot, path)] : [];
  });
}

test("every console test file is selected by the test command", () => {
  assert.ok(testGlobs.length > 0, "the console test command must declare file globs");
  const selected = new Set(testGlobs.flatMap((pattern) => globSync(pattern, { cwd: consoleRoot })));
  const unselected = findTestFiles().filter((file) => !selected.has(file));
  assert.deepEqual(unselected, [], `console test files the test command does not run: ${unselected.join(", ")}`);
});
