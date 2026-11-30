// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { consentAccessWords } from "../server/routes/as-consent-ui-helpers.ts";
test("consent uses permission expiry, never a data-retention duration, for how long access lasts", () => {
  assert.equal(consentAccessWords("continuous"), "Ongoing access.");
  assert.equal(consentAccessWords("continuous", null), "Access lasts until you remove it.");
  assert.equal(consentAccessWords("continuous", "2027-01-02T12:00:00Z"), "Access lasts until 2027-01-02T12:00:00Z.");
  assert.equal(consentAccessWords("single_use"), "One-time access.");
  assert.equal(consentAccessWords("one_time"), "Access duration is not known yet.");
  assert.equal(consentAccessWords(undefined), "Access duration is not known yet.");
});
