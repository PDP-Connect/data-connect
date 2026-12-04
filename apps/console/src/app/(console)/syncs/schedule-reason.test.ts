// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { UNKNOWN_VALUE_SENTENCE } from "../lib/enum-labels.ts";
import { scheduleReasonSentence } from "./schedule-reason.ts";

test("a known schedule reason gets its own sentence", () => {
  assert.match(scheduleReasonSentence("recommended_mode=paused"), /run by hand/);
  assert.match(scheduleReasonSentence("derived_mode=manual (x)"), /need you to be there/);
  assert.equal(
    scheduleReasonSentence("manifest declares no capabilities"),
    "This connector did not provide the details DataConnect needs to set up an automatic schedule."
  );
  assert.equal(
    scheduleReasonSentence("manifest declares an unsupported auth requirement"),
    "This connector needs a sign-in method that DataConnect does not support for automatic schedules."
  );
});

test("an unknown schedule reason gets the neutral sentence, not a guess", () => {
  assert.equal(scheduleReasonSentence("public_listing.tier=preview"), UNKNOWN_VALUE_SENTENCE);
});
