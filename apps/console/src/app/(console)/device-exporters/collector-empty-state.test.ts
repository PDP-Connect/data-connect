// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packagesCopy } from "../settings/packages/package-rows-model.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

test("Experimental is a badge, not a plain word in the title", async () => {
  const page = await readFile(`${HERE}page.tsx`, "utf8");
  assert.match(page, /data-testid="experimental-badge"/);
  // GRAMMAR.md: the pill is the shared .rr-g-tag, drawn once in grammar.css.
  assert.match(page, /className="rr-g-tag"/);
  const grammar = await readFile(`${HERE}../../../styles/grammar.css`, "utf8");
  assert.match(grammar, /\.rr-g-tag \{[^}]*border-radius: var\(--pill\);/);
});

test("the empty line has room above it, away from the button", async () => {
  const list = await readFile(`${HERE}collector-list.tsx`, "utf8");
  // GRAMMAR.md 8: the empty line is a row-height line in the place the first row will take.
  assert.match(list, /<EmptyRows note="No collectors yet\." \/>/);
});

test("with no data source updates the page says everything is up to date", () => {
  assert.equal(packagesCopy.empty, "Every data source is up to date.");
});

// Round 9 (F38): the pill is a small line above the title, never alone below it.
test("the Experimental badge sits on its own line above the title", async () => {
  const page = await readFile(`${HERE}page.tsx`, "utf8");
  assert.match(page, /<span className="rr-g-tag" data-testid="experimental-badge">Experimental<\/span>\s*Collectors on your devices/);
});
