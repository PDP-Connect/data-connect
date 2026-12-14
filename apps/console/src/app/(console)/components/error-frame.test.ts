// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { offersServerChecks } from "./error-frame-links.ts";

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

test("a failed page never offers a link to Server checks on a Server checks page, or in the desktop app", () => {
  assert.equal(offersServerChecks(false, "/explore"), true);
  assert.equal(offersServerChecks(false, null), true);
  assert.equal(offersServerChecks(false, "/server-checks"), false);
  assert.equal(offersServerChecks(false, "/server-checks/sign-in-apps-for-data-sources"), false);
  assert.equal(offersServerChecks(false, "/server-checks-extra"), true);
  assert.equal(offersServerChecks(true, "/explore"), false);
  assert.ok(read("./error-frame.tsx").includes("offersServerChecks("));
});

test("the failure page draws its retry and sign-in actions as shared buttons, not raw buttons", () => {
  for (const p of ["./error-frame.tsx", "./segment-error.tsx"]) {
    const src = read(p);
    assert.doesNotMatch(src, /<button\b/u, p);
    assert.match(src, /<Button\b/u, p);
  }
});

test("Explore's failed page says it could not load once", () => {
  const src = read("../explore/error.tsx");
  assert.doesNotMatch(src, /description=/u);
  assert.doesNotMatch(src, /EXPLORE_FAILED_MESSAGE/u);
});

test("Copy details for support is a button in line with the failed page's buttons", () => {
  const src = read("./error-frame.tsx");
  assert.doesNotMatch(src, /SupportCopy[^>]*tone="quiet"/u);
  assert.match(src, /rr-g-buttons[\s\S]*<SupportCopy/u);
});
