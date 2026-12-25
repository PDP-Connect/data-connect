// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The build's last step (scripts/check-offered.ts) fails when the page offers other services than the app, or gives another number.

import assert from "node:assert/strict";
import test from "node:test";
import { offeredProblems } from "../../scripts/check-offered.ts";
import type { WallState } from "./catalog.ts";

const chip = (key: string, tier: string) => `<li class="site-chip" data-key="${key}" data-tier="${tier}">${key}</li>`;
const count = (number: number) => `<span class="site-count" data-count="offered">${number}</span>`;
const page = (offered: readonly string[], number = offered.length) => `${count(number)}<ul>${offered.map((key) => chip(key, "offered")).join("")}${chip("steam", "development")}</ul>${count(number)}`;
const state = (offered: readonly string[], extras: WallState["extras"] = []): WallState => ({
  counts: { development: 1, offered: offered.length + extras.length },
  extras,
  files: [],
  tiers: { ...Object.fromEntries(offered.map((key) => [key, "offered" as const])), steam: "development" },
});

test("the same services and the same number: nothing is wrong", () => {
  assert.deepEqual(offeredProblems(page(["amazon", "uber"]), state(["uber", "amazon"])), []);
  assert.deepEqual(offeredProblems(page(["amazon", "bluesky"]), state(["amazon"], [{ key: "bluesky", name: "Bluesky", tier: "offered" }])), []);
});

test("a service too many, one too few, and a wrong or missing number are each said", () => {
  assert.deepEqual(offeredProblems(page(["amazon", "gmail"]), state(["amazon"])), ["the page offers what the app does not: gmail", "the page says 2 and 2; the app offers 1"]);
  assert.deepEqual(offeredProblems(page(["amazon"]), state(["amazon", "uber"])), ["the page does not offer what the app does: uber", "the page says 1 and 1; the app offers 2"]);
  assert.deepEqual(offeredProblems(page(["amazon"], 9), state(["amazon"])), ["the page says 9 and 9; the app offers 1"]);
  assert.deepEqual(offeredProblems(chip("amazon", "offered"), state(["amazon"])), ["the page says no number; the app offers 1"]);
});

test("a published catalog that offers nothing fails, also when the page agrees with it", () => {
  assert.deepEqual(offeredProblems(page([]), state([])), ["the published catalog offers no service"]);
});
