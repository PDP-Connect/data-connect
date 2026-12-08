// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SIGN_OUT_ALL_DEVICES_CONFIRM, SIGN_OUT_OTHER_DEVICES_CONFIRM, SIGN_OUT_THIS_DEVICE_CONFIRM } from "./sign-out-words.ts";

/** The files that show each question today. The job that moves them to the home updates this list and the check. */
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
      assert.ok(source.includes(text), `${file} no longer contains "${text}"`);
    }
  });
}
