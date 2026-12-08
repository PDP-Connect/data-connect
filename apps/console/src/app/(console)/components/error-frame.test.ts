// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("the error frame wraps the page in the normal shell and always offers a way back", () => {
  const frame = read("./error-frame.tsx");
  assert.ok(frame.includes("RecordroomShellWithPalette"));
  assert.ok(frame.includes('href="/"'));
  assert.ok(frame.includes("Back to Home"));
});

test("every route's error file renders through the shared frame", () => {
  for (const p of ["../error.tsx", "./read-error-boundary.tsx", "../settings/error.tsx", "../explore/error.tsx", "../apps/error.tsx", "../data-sources/error.tsx"]) {
    const src = read(p);
    assert.ok(src.includes("error-frame") || src.includes("DashboardReadError"), p);
  }
});
