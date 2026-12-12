// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packagesCopy } from "../settings/packages/package-rows-model.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

// Settings > Early features is where a person turns collectors on and is told they are early.
test("the collectors page does not call itself experimental, in its intro or as a badge", async () => {
  const page = await readFile(`${HERE}page.tsx`, "utf8");
  assert.match(page, /intro="A collector runs/);
  assert.doesNotMatch(page, /Experimental|experimental-badge/);
});

test("the empty line has room above it, away from the button", async () => {
  const list = await readFile(`${HERE}collector-list.tsx`, "utf8");
  // GRAMMAR.md 8: the empty line is a row-height line in the place the first row will take.
  assert.match(list, /<EmptyRows note="No collectors yet\." \/>/);
});

test("with no data source updates the page says everything is up to date", () => {
  assert.equal(packagesCopy.empty, "Every data source is up to date.");
});
