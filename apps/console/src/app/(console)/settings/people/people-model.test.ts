// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { countedList, firstInviteOutcome, notYoursSentence, savedBeforeSignInSentence } from "./people-model.ts";

test("what is left is counted in kinds a person knows, with singular and plural from one counting function", () => {
  assert.equal(countedList({ "client metadata documents": 2 }), "2 apps");
  assert.equal(countedList({ sources: 1, "source settings": 1, "source credentials": 1 }), "1 data source", "one source, not its three parts");
  assert.equal(
    countedList({ apps: 1, tokens: 2, "device approvals": 1, schedules: 3, webhooks: 1, imports: 2 }),
    "1 app, 2 scripts or tools, 1 device, 3 schedules, and 3 other items"
  );
  assert.equal(countedList({ records: 2 }), "2 data sources", "records count the sources they came from");
  assert.equal(countedList({ "Home choices": 1 }), "1 other item");
  assert.equal(countedList({}), "");
});

test("the case 1 sentence and the not-yours sentence read as ruled", () => {
  assert.equal(
    savedBeforeSignInSentence({ sources: 1, apps: 2 }),
    "This server holds some things saved before your sign-in was set up: 1 data source and 2 apps. Only you have ever had an account here, so they are yours."
  );
  assert.equal(notYoursSentence({ apps: 1 }), "Some things here are not yours: 1 app. Inviting is off until they are.");
  assert.equal(notYoursSentence({}), "Inviting is off until everything here is yours.");
});

test("the server's check answer keeps what is not the admin's, and an already-passed check has none", () => {
  const failed = firstInviteOutcome.parse({
    displayName: "Sam Rivera",
    invitingAllowed: false,
    signInName: "sam",
    ownership: { summary: "Some things here have no owner: 2 apps.", counts: { sources: 2 }, passed: false, unowned: { apps: 2 } },
  });
  assert.deepEqual(failed.ownership?.unowned, { apps: 2 });
  assert.equal(failed.claimOffered, false, "Make them mine is offered only when the server says so");
  const again = firstInviteOutcome.parse({ displayName: "Sam Rivera", invitingAllowed: true, signInName: "sam", ownership: null });
  assert.equal(again.ownership, null);
});

test("space is shown in words a person uses, never in bytes", async () => {
  const { spaceWords } = await import("./people-model.ts");
  assert.equal(spaceWords(0), "No data yet");
  assert.equal(spaceWords(556), "Under 1 MB");
  assert.equal(spaceWords(1_200_000_000), "1.20 GB");
});

test("the signed-in person's row comes first even when an earlier admin is listed before them", async () => {
  const { rosterOrder } = await import("./people-model.ts");
  const row = (id: string, role: "admin" | "person", current: boolean) => ({
    id,
    current,
    canRestore: false,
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
