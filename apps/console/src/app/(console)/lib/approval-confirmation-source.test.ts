// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const SRC = new URL("../../", import.meta.url).pathname;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

// The person's own act sends it: a tick on the saved review, and the press on Allow on the app's permission page
// (consent-screen/consent-picker-plain-form.test.mjs holds that only that press posts it).
test("no console approval path sends the confirmation as a wire constant or from a hidden input", () => {
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(
      text,
      /confirm_reviewed_decision\s*:\s*true/,
      `${file} sends the confirmation without the person's tick`
    );
    assert.doesNotMatch(
      text,
      /name="confirm_reviewed_decision"[^>]*type="hidden"|type="hidden"[^>]*name="confirm_reviewed_decision"/,
      `${file} posts the confirmation from a hidden input`
    );
  }
});
