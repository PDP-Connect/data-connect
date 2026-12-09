// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { firstInviteOutcome, passedSummary } from "./people-model.ts";

test("a passed check names the admin's data sources, apps and tokens as the approved screen does", () => {
  assert.equal(
    passedSummary({ sources: 32, apps: 3, tokens: 2, "sign-ins": 9 }),
    "Everything here is yours. 32 data sources, 3 apps, and 2 tokens."
  );
  assert.equal(passedSummary({ sources: 1, apps: 1, tokens: 1 }), "Everything here is yours. 1 data source, 1 app, and 1 token.");
  assert.equal(passedSummary({ sources: 2, apps: 0, tokens: 0 }), "Everything here is yours. 2 data sources.");
  assert.equal(passedSummary({ sources: 2, apps: 0, tokens: 5 }), "Everything here is yours. 2 data sources and 5 tokens.");
  assert.equal(passedSummary({}), "Everything here is yours.");
});

test("the server's check answer keeps its counts, and an already-passed check has none", () => {
  const passed = firstInviteOutcome.parse({
    displayName: "Sam Rivera",
    invitingAllowed: true,
    signInName: "sam",
    ownership: { summary: "Everything here is yours: 2 sources.", counts: { sources: 2 }, passed: true, unowned: {} },
  });
  assert.deepEqual(passed.ownership?.counts, { sources: 2 });
  const again = firstInviteOutcome.parse({ displayName: "Sam Rivera", invitingAllowed: true, signInName: "sam", ownership: null });
  assert.equal(again.ownership, null);
});

test("the sentence over 'Make them mine' counts records and changes with who can act", async () => {
  const { unassignedWords } = await import("./people-model.ts");
  assert.equal(
    unassignedWords(2, true),
    "2 records aren’t assigned to anyone. They were copied before this server had people. Make them yours to turn on inviting."
  );
  assert.equal(
    unassignedWords(2, false),
    "2 records aren’t assigned to anyone. They were copied before this server had people. Inviting is off until these are assigned."
  );
  assert.match(unassignedWords(1, true), /^1 record isn’t assigned to anyone\. It was copied/);
});

test("a claim cannot clear what is not the admin's rows, and the page says so", async () => {
  const { blockedBeyondClaim, unassignedWords } = await import("./people-model.ts");
  assert.equal(blockedBeyondClaim({ claimable: 2, unowned: { apps: 1, schedules: 1, records: 0 } }), false);
  assert.equal(blockedBeyondClaim({ claimable: 2, unowned: { apps: 1, records: 1 } }), true, "records from sources that are not the admin's");
  assert.equal(blockedBeyondClaim({ claimable: 1, unowned: { apps: 3 } }), true, "more with no owner than a claim can take");
  assert.equal(
    unassignedWords(2, true, true),
    "2 records aren’t assigned to anyone. They were copied before this server had people. Make them yours, then deal with what is left."
  );
});

test("space is shown in words a person uses, never in bytes", async () => {
  // People and Storage share one rule (settings/space-used-words.ts).
  const { spaceWords } = await import("../space-used-words.ts");
  assert.equal(spaceWords(0), "Nothing stored yet");
  assert.equal(spaceWords(556), "Less than 1 MB");
  assert.equal(spaceWords(1_200_000_000), "1.2 GB");
});

test("the signed-in person's row comes first even when an earlier admin is listed before them", async () => {
  const { rosterOrder } = await import("./people-model.ts");
  const row = (id: string, role: "admin" | "person", current: boolean) => ({
    id,
    current,
    canRestore: false,
    canHelpSignIn: false,
    name: id,
    signInName: id,
    signInContact: null,
    signInMethod: "password",
    role,
    state: "active" as const,
    storageBytes: null,
  });
  // As the server lists them: by when each person joined.
  const listed = [row("first-admin", "admin", false), row("member", "person", false), row("second-admin", "admin", true)];
  assert.deepEqual(
    rosterOrder(listed).map((person) => person.id),
    ["second-admin", "first-admin", "member"]
  );
});
