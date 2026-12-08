// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RECOVERY_KEY_NO_PASSWORD, RECOVERY_KEY_TOO_MANY_TRIES, RECOVERY_KEY_WRONG_PASSWORD } from "./recovery-key-words.ts";

/** The files that write each refusal today. The job that moves them to the home updates this list and the check. */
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
      assert.ok(source.includes(text), `${file} no longer contains "${text}"`);
    }
  });
}
