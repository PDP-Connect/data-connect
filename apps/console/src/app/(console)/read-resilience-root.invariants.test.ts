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
  assert.match(src, /createReadErrorBoundary\("This page"/);
  assert.match(src, /Nothing was changed\. Try again\./);
});

test("every error page copies only safe facts, never the raw exception text", async () => {
  const shared = await readFile(SHARED_BOUNDARY_FILE, "utf8");
  const frame = await readFile(`${HERE}components/error-frame.tsx`, "utf8");
  assert.doesNotMatch(shared, /error\.message/);
  assert.match(frame, /<SupportCopy digest=\{error\.digest\}/);
  assert.doesNotMatch(frame, /error\.message/);
});
