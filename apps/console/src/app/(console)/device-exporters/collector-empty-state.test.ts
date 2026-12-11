// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packagesCopy } from "../settings/packages/package-rows-model.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

test("Experimental is said once, in the first sentence of the intro, not as a badge", async () => {
  const page = await readFile(`${HERE}page.tsx`, "utf8");
  assert.match(page, /intro="Experimental\. A collector runs/);
  assert.doesNotMatch(page, /experimental-badge/);
});

test("the empty line has room above it, away from the button", async () => {
  const list = await readFile(`${HERE}collector-list.tsx`, "utf8");
  // GRAMMAR.md 8: the empty line is a row-height line in the place the first row will take.
  assert.match(list, /<EmptyRows note="No collectors yet\." \/>/);
});

test("with no data source updates the page says everything is up to date", () => {
  assert.equal(packagesCopy.empty, "Every data source is up to date.");
});
