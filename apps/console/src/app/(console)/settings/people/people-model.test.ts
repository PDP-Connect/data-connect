// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { firstInviteOutcome, passedSummary } from "./people-model.ts";

test("a passed check names the admin's data sources, apps and tokens as the approved screen does", () => {
  assert.equal(
    passedSummary({ sources: 32, apps: 3, tokens: 2, "sign-ins": 9 }),
    "Everything here is yours. 32 data sources, 3 apps and 2 tokens."
  );
  assert.equal(passedSummary({ sources: 1, apps: 1, tokens: 1 }), "Everything here is yours. 1 data source, 1 app and 1 token.");
  assert.equal(passedSummary({ sources: 2, apps: 0, tokens: 0 }), "Everything here is yours. 2 data sources.");
  assert.equal(passedSummary({ sources: 2, apps: 0, tokens: 5 }), "Everything here is yours. 2 data sources and 5 tokens.");
  assert.equal(passedSummary({}), "Everything here is yours.");
});

test("the server's check answer keeps its counts, and an already-passed check has none", () => {
  const passed = firstInviteOutcome.parse({
    invitingAllowed: true,
    signInName: "sam",
    ownership: { summary: "Everything here is yours: 2 sources.", counts: { sources: 2 }, passed: true, unowned: {} },
  });
  assert.deepEqual(passed.ownership?.counts, { sources: 2 });
  const again = firstInviteOutcome.parse({ invitingAllowed: true, signInName: "sam", ownership: null });
  assert.equal(again.ownership, null);
});
