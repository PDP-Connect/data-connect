// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { UNKNOWN_VALUE_SENTENCE } from "./enum-labels.ts";

const ROOTS = [
  new URL("../../../", import.meta.url).pathname,
  new URL("../../../../../../reference-implementation/vendor/operator-ui/src/", import.meta.url).pathname,
];
const SOURCE_FILE = /\.tsx?$/;
const TEST_FILE = /\.test\.tsx?$/;

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        yield* sourceFiles(full);
      }
    } else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      yield full;
    }
  }
}

test("the unknown-value sentence is written in exactly one source file", () => {
  const holders = ROOTS.flatMap((root) => [...sourceFiles(root)]).filter((file) =>
    readFileSync(file, "utf8").includes(UNKNOWN_VALUE_SENTENCE)
  );
  assert.equal(holders.length, 1, `write the sentence only in lib/enum-labels.ts; found it in: ${holders.join(", ")}`);
  assert.ok(holders[0]?.endsWith("lib/enum-labels.ts"));
});
