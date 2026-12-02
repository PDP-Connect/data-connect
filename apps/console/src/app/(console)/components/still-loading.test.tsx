// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { STILL_LOADING_DELAY_MS } from "./still-loading.tsx";

test("the delay is a few seconds, not instant and not a minute", () => {
  assert.ok(STILL_LOADING_DELAY_MS >= 3_000 && STILL_LOADING_DELAY_MS <= 15_000);
});

test("every loading screen gets it from the one shared loading frame", () => {
  const frame = readFileSync(new URL("./route-loading.tsx", import.meta.url), "utf8");
  assert.ok(frame.includes("<StillLoading message="));
});

test("it says Still loading and offers Try again", () => {
  const src = readFileSync(new URL("./still-loading.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("Still loading…"));
  assert.ok(src.includes("Try again"));
});
