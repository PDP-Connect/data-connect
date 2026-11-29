// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEV_SET_EXPECTED_TO_FAIL, runDevSuite } from "./ratchet.ts";
import { connectionsOf, lookupRecord } from "./world/world.ts";

/**
 * Failing first. The dev-set conversation suite runs the app half, which does not
 * exist yet. While DEV_SET_EXPECTED_TO_FAIL is true this test is green only if the
 * suite fails. If the suite passes with the flag still true, this goes red: flip
 * the flag in the same change that makes it pass.
 */
test("dev-set conversation suite: expected to fail until the app half exists", async () => {
  const outcome = await runDevSuite({ connectionsOf, record: lookupRecord });
  const passing = outcome.status === "scored" && outcome.passed;
  if (DEV_SET_EXPECTED_TO_FAIL) {
    assert.equal(passing, false, "the dev-set suite now passes: set DEV_SET_EXPECTED_TO_FAIL to false in ratchet.ts");
    console.log(
      outcome.status === "no-app-half"
        ? `dev-set suite fails: ${outcome.reason}`
        : "dev-set suite fails: scored below 100%"
    );
  } else {
    assert.equal(outcome.status, "scored", "the app half is missing");
    assert.equal(passing, true, "the dev-set suite must score 100% on every category");
  }
});
