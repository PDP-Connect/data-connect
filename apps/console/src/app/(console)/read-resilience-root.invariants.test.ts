// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ERROR_FILE = `${HERE}error.tsx`;

const SHARED_BOUNDARY_FILE = `${HERE}components/read-error-boundary.tsx`;

test("the root keeps the console frame and its recovery actions", async () => {
  const src = await readFile(ERROR_FILE, "utf8");
  assert.match(src, /<RecordroomShellWithPalette>\s*<DashboardReadError \{\.\.\.props\} \/>/);
  assert.match(src, /<ListLoadingSkeleton label="DataConnect"/);
  assert.match(src, /This page could not be loaded\./);
  assert.match(src, /Try again\. If it keeps happening, check that DataConnect is running\./);
  assert.match(src, /href="\/owner\/login\?return_to=%2F">\s*Sign in again/);
});

test("the root opts into folded details for operator diagnostics", async () => {
  const root = await readFile(ERROR_FILE, "utf8");
  const shared = await readFile(SHARED_BOUNDARY_FILE, "utf8");
  assert.match(root, /showDetails: true/);
  assert.match(shared, /<details\b[\s\S]*<summary[^>]*>Details<\/summary>[\s\S]*\{details\}[\s\S]*<\/details>/);
  assert.equal(shared.match(/error\.message/g)?.length, 1);
});
