// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RECOVERY_KEY_NO_PASSWORD, RECOVERY_KEY_TOO_MANY_TRIES, RECOVERY_KEY_WRONG_PASSWORD } from "./recovery-key-words.ts";

/** Both the action result and its screen use the same recovery key words. */
const CALL_SITES = ["recovery-key-actions.ts", "recovery-key-setting.tsx"];

const REFUSALS = {
  RECOVERY_KEY_NO_PASSWORD,
  RECOVERY_KEY_TOO_MANY_TRIES,
  RECOVERY_KEY_WRONG_PASSWORD,
};

for (const [name, text] of Object.entries(REFUSALS)) {
  test(`source: ${name} is the text the recovery key action and screen both use, so a hand edit of one is caught`, () => {
    for (const file of CALL_SITES) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      assert.match(source, new RegExp(`\\b${name}\\b[\\s\\S]*\\b${name}\\b`), `${file} imports and uses ${name}`);
      assert.ok(!source.includes(text), `${file} contains a second copy of "${text}"`);
    }
  });
}
