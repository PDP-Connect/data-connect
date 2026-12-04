// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const script = readFileSync(new URL("../../docker/neko/start-chromium.sh", import.meta.url), "utf8");
const start = script.indexOf("\nSCREEN=");
const end = script.indexOf("\n# Binary selection", start);
assert.ok(start >= 0 && end > start, "window-size block exists");
// Run the production shell block, but do not launch a browser or connect to X.
const dimensions = (screen: string) => execFileSync("sh", [
  "-c", script.slice(start, end) + '\nprintf "%s,%s" "$WIDTH" "$HEIGHT"',
], { encoding: "utf8", env: { ...process.env, NEKO_DESKTOP_SCREEN: screen } });

test("a single number is not treated as both screen dimensions", () => {
  assert.equal(dimensions("900"), "1440,900");
});

test("a valid screen specification keeps both configured dimensions", () => {
  assert.equal(dimensions("1920x1080@60"), "1920,1080");
});
