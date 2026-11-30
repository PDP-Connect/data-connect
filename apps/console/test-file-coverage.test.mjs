// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const consoleRoot = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(consoleRoot, "package.json"), "utf8"));
const skipList = JSON.parse(readFileSync(join(consoleRoot, "test-skip-list.json"), "utf8"));
const testGlobs = [...packageJson.scripts.test.matchAll(/["']([^"']*\.test\.[^"']+)["']/g)].map((match) => match[1]);

function findTestFiles(directory = consoleRoot) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findTestFiles(path);
    return /\.test\.(?:[cm]?jsx?|tsx?)$/.test(entry.name) ? [relative(consoleRoot, path)] : [];
  });
}

test("every console test file is selected by the test command or has a reasoned skip", () => {
  assert.ok(testGlobs.length > 0, "the console test command must declare file globs");
  const discovered = new Set(findTestFiles());
  const selected = new Set(testGlobs.flatMap((pattern) => globSync(pattern, { cwd: consoleRoot })));
  const skipped = new Set(Object.keys(skipList));

  for (const file of skipped) {
    assert.ok(discovered.has(file), `skip list entry no longer exists: ${file}`);
    assert.equal(typeof skipList[file], "string");
    assert.ok(skipList[file].trim(), `skip list entry needs a reason: ${file}`);
    assert.equal(skipList[file].includes("\n"), false, `skip reason must be one line: ${file}`);
  }

  const uncovered = [...discovered].filter((file) => !selected.has(file) && !skipped.has(file));
  assert.deepEqual(uncovered, [], `console test files are not run or skipped: ${uncovered.join(", ")}`);
});
