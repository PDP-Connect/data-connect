// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One source of truth for "may this app read this field": `isFieldGranted` in operator-ui's explorer-utils.ts.
 * Fails if any other console or operator-ui source compares `granted` with `false` itself.
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CONSOLE_SRC = fileURLToPath(new URL("../../../", import.meta.url));
const OPERATOR_UI_SRC = fileURLToPath(new URL("../../../../../../reference-implementation/vendor/operator-ui/src/", import.meta.url));
const PREDICATE_FILE = "explorer-utils.ts";
const THIS_FILE = "granted-predicate.test.ts";
const SOURCE_FILE_RE = /\.(ts|tsx)$/;
const GRANTED_COMPARED_TO_FALSE_RE = /granted\s*[!=]==\s*false/;

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      if (entry.name === "node_modules" || entry.name === ".next") {
        return [];
      }
      const path = join(dir, entry.name);
      return entry.isDirectory() ? sourceFiles(path) : SOURCE_FILE_RE.test(entry.name) ? [path] : [];
    })
  );
  return nested.flat();
}

test("only isFieldGranted compares `granted` with false", async () => {
  const files = [...(await sourceFiles(CONSOLE_SRC)), ...(await sourceFiles(OPERATOR_UI_SRC))];
  assert.ok(files.length > 100, "the scan found the source trees");
  const offenders: string[] = [];
  for (const file of files) {
    if (file.endsWith(`/${PREDICATE_FILE}`) || file.endsWith(`/${THIS_FILE}`)) {
      continue;
    }
    if (GRANTED_COMPARED_TO_FALSE_RE.test(await readFile(file, "utf8"))) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [], "use isFieldGranted from explorer-utils instead of comparing `granted` to false");
});
