// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SIGN_OUT_ALL_DEVICES_CONFIRM, SIGN_OUT_OTHER_DEVICES_CONFIRM, SIGN_OUT_THIS_DEVICE_CONFIRM } from "./sign-out-words.ts";

/** Both sign-out screens use the same confirmation questions. */
const CALL_SITES = ["owner-sessions-setting.tsx", "signed-in-sessions.tsx"];

const QUESTIONS = {
  SIGN_OUT_ALL_DEVICES_CONFIRM,
  SIGN_OUT_OTHER_DEVICES_CONFIRM,
  SIGN_OUT_THIS_DEVICE_CONFIRM,
};

for (const [name, text] of Object.entries(QUESTIONS)) {
  test(`source: ${name} is the text both sign-out screens show, so a hand edit of one screen is caught`, () => {
    for (const file of CALL_SITES) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      assert.match(source, new RegExp(`\\b${name}\\b[\\s\\S]*\\b${name}\\b`), `${file} imports and uses ${name}`);
      assert.ok(!source.includes(text), `${file} contains a second copy of "${text}"`);
    }
  });
}
