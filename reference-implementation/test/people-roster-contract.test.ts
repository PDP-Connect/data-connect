// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS } from "../server/stores/people-store.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";
import { managementPath, peoplePath, requestPeople } from "./helpers/people/roster-request.ts";

test("People roster contract", async (t) => {
  // Both cases share the one world admitted to this test file’s database.
  const world = await startPeopleWorld();
  t.after(() => world.close());

  await t.test("the management roster has only the targets an admin needs", async () => {
    const { A, B } = world.people;
    const person = await createPeopleStore().findBySubject(B.subject);
    assert.ok(person);
    assert.equal((await requestPeople(world.asUrl, managementPath, "")).status, 401);
    assert.equal((await requestPeople(world.asUrl, managementPath, B.sessionCookie)).status, 404);
    const paused = await requestPeople(world.asUrl, `${peoplePath}/${person.personId}/access`, A.sessionCookie, {
      action: "pause",
    });
    assert.equal(paused.status, 204);

    const response = await requestPeople(world.asUrl, managementPath, A.sessionCookie);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const { people } = (await response.json()) as {
      people: Array<{ id: string; current: boolean; canRestore: boolean; state: string }>;
    };
    assert.equal(people.filter((p) => p.current).length, 1);
    assert.equal(people.find((p) => p.current)?.canRestore, false);
    const member = people.find((p) => p.id === person.personId);
    assert.ok(member);
    assert.deepEqual(Object.keys(member).sort(), [
      "canHelpSignIn",
      "canRestore",
      "current",
      "id",
      "joinedThroughService",
      "name",
      "noLongerIn",
      "role",
      "signInContact",
      "signInMethod",
      "signInName",
      "signInService",
      "signInWays",
      "state",
      "storageBytes",
    ]);
    assert.equal(member.current, false);
    assert.equal(member.state, "paused");
    assert.equal(member.canRestore, true);
    const ordinary = await requestPeople(world.asUrl, peoplePath, A.sessionCookie);
    assert.equal(ordinary.status, 200);
    const ordinaryBody = await ordinary.text();
    assert.equal(ordinaryBody.includes(person.personId), false);
    assert.equal(ordinaryBody.includes("canRestore"), false);
  });

  await t.test("People offers Bring back only when a removed person could sign in again", async (t) => {
    t.diagnostic(`People roster restore offer backend: ${world.backend}`);
    const { A, B } = world.people;
    const store = createPeopleStore();
    const withPassword = await store.findBySubject(B.subject);
    assert.ok(withPassword?.hasVerifier);
    const noWayIn = await store.createPerson({
      isAdmin: false,
      name: "Former service member",
      signInName: null,
      subjectId: "fixture-removed-no-way-in",
      verifier: null,
    });
    const expired = await store.createPerson({
      isAdmin: false,
      name: "Expired removal",
      signInName: null,
      subjectId: "fixture-expired-removal",
      verifier: null,
    });
    const now = Math.floor(Date.now() / 1000);
    // Seed the removed state for these synthetic rows, clearing the earlier pause as the removal path does.
    await store.withPeopleWriteFence(["people"], async (tx) => {
      await tx.exec("UPDATE people SET removed_at = ?, paused_at = NULL WHERE person_id IN (?, ?)", [now, withPassword.personId, noWayIn.personId]);
      await tx.exec("UPDATE people SET removed_at = ? WHERE person_id = ?", [now - PERSON_REMOVAL_RETENTION_SECONDS - 1, expired.personId]);
    });

    const response = await requestPeople(world.asUrl, managementPath, A.sessionCookie);
    assert.equal(response.status, 200);
    const { people } = (await response.json()) as {
      people: Array<{ id: string; state: string; canRestore: boolean; cantRestoreReason?: string }>;
    };
    const ready = people.find((person) => person.id === withPassword.personId);
    const blocked = people.find((person) => person.id === noWayIn.personId);
    const outsideWindow = people.find((person) => person.id === expired.personId);
    assert.equal(ready?.state, "being removed");
    assert.equal(ready?.canRestore, true);
    assert.equal(ready?.cantRestoreReason, undefined);
    assert.equal(blocked?.state, "being removed");
    assert.equal(blocked?.canRestore, false);
    assert.equal(blocked?.cantRestoreReason, "no_way_in");
    assert.equal(outsideWindow?.canRestore, false);
    assert.equal(outsideWindow?.cantRestoreReason, undefined);

    const ordinary = await requestPeople(world.asUrl, peoplePath, A.sessionCookie);
    assert.equal(ordinary.status, 200);
    assert.doesNotMatch(await ordinary.text(), /cantRestoreReason|no_way_in/);

    const page = await fetch(new URL(peoplePath, world.asUrl), {
      headers: { Accept: "text/html", Cookie: A.sessionCookie },
      redirect: "manual",
    });
    assert.equal(page.status, 200);
    const sections = (await page.text()).match(/<section class="hosted-ui-surface">[\s\S]*?<\/section>/g) ?? [];
    const blockedRow = sections.find((section) => section.includes("Former service member"));
    assert.ok(blockedRow);
    assert.match(blockedRow, /<dd>No way to sign in<\/dd>/);
    assert.ok(blockedRow.includes("Can’t be brought back: they would have no way to sign in."));
    assert.doesNotMatch(blockedRow, /<button|<form|Bring back/);
    const readyRow = sections.find((section) => section.includes(`${peoplePath}/${withPassword.personId}/access`));
    assert.ok(readyRow?.includes(">Bring back</button>"));
    const expiredRow = sections.find((section) => section.includes("Expired removal"));
    assert.ok(expiredRow);
    assert.doesNotMatch(expiredRow, /Bring back|Can’t be brought back/);
  });
});
