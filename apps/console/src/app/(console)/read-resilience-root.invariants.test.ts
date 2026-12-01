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
  // The shared boundary draws the console frame (header, menu, a way back) around the failure.
  const shared = await readFile(SHARED_BOUNDARY_FILE, "utf8");
  assert.match(shared, /<ErrorFrame>\s*<ErrorPage/);
  assert.match(src, /<ListLoadingSkeleton label="DataConnect"/);
  assert.match(src, /This page could not be loaded\./);
  assert.match(src, /Nothing was changed\. Try again\./);
  assert.match(src, /href="\/owner\/login\?return_to=%2F">\s*Sign in again/);
});

test("the root offers its error text through Copy details for support, not on the page", async () => {
  const root = await readFile(ERROR_FILE, "utf8");
  const shared = await readFile(SHARED_BOUNDARY_FILE, "utf8");
  assert.match(root, /showDetails: true/);
  assert.match(shared, /details=\{details\}/);
  assert.doesNotMatch(shared, /<summary/);
  assert.equal(shared.match(/error\.message/g)?.length, 1);
});
