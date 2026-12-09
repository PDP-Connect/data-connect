// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { countedList, firstInviteOutcome, notYoursSentence, savedBeforeSignInSentence } from "./people-model.ts";

const plan = (counts: Record<string, number>) => ({ counts });

test("what the press moves is said in kinds a person knows, each number the server's count, singular and plural from one function", () => {
  assert.equal(countedList(plan({ app: 2 })), "2 apps");
  assert.equal(countedList(plan({ "data source": 1 })), "1 data source");
  assert.equal(
    countedList(plan({ app: 1, device: 1, other: 3, schedule: 3, "script or tool": 2 })),
    "1 app, 2 scripts or tools, 1 device, 3 schedules, and 3 other items"
  );
  assert.equal(countedList(plan({ other: 1 })), "1 other item");
  assert.equal(countedList(plan({})), "");
});

test("the case 1 sentence reads as ruled; the not-yours sentence names kinds with no numbers", () => {
  assert.equal(
    savedBeforeSignInSentence(plan({ app: 2, "data source": 1 })),
    "This server holds some things saved before your sign-in was set up: 1 data source and 2 apps. Only you have ever had an account here, so they are yours."
  );
  assert.equal(notYoursSentence({ apps: 1 }), "Some things here are not yours: apps. Inviting is off until they are.");
  assert.equal(
    notYoursSentence({ "client metadata documents": 2, records: 1, "source settings": 1, webhooks: 1 }),
    "Some things here are not yours: data sources, apps, other items, and records. Inviting is off until they are."
  );
  assert.equal(notYoursSentence({}), "Inviting is off until everything here is yours.");
});

test("the server's check answer keeps what is not the admin's and what the press would move; an already-passed check has none", () => {
  const failed = firstInviteOutcome.parse({
    displayName: "Sam Rivera",
    invitingAllowed: false,
    signInName: "sam",
    ownership: { summary: "Some things here have no owner: 2 apps.", counts: { sources: 2 }, passed: false, unowned: { apps: 2 } },
  });
  assert.deepEqual(failed.ownership?.unowned, { apps: 2 });
  assert.equal(failed.claimOffered, false, "Make them mine is offered only when the server says so");
  assert.equal(failed.claimPlan, null, "and with it, what it moves");
  const offered = firstInviteOutcome.parse({
    claimOffered: true,
    claimPlan: { counts: { app: 2 } },
    displayName: "Sam Rivera",
    invitingAllowed: false,
    ownership: { summary: "", unowned: { apps: 2 } },
    signInName: "sam",
  });
  assert.deepEqual(offered.claimPlan, { counts: { app: 2 } });
  const again = firstInviteOutcome.parse({ displayName: "Sam Rivera", invitingAllowed: true, signInName: "sam", ownership: null });
  assert.equal(again.ownership, null);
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
