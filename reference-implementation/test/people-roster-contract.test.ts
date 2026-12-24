// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { rebuildRetainedSize } from "../server/retained-size-read-model.ts";
import { createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS } from "../server/stores/people-store.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";
import { managementPath, peoplePath, requestPeople } from "./helpers/people/roster-request.ts";

test("People roster contract", async (t) => {
  // Both cases share the one world admitted to this test file’s database.
  const world = await startPeopleWorld();
  t.after(() => world.close());

  await t.test("the management roster has only the targets an admin needs", async () => {
    const { A, B } = world.people;
    await rebuildRetainedSize();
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
      people: Array<{ id: string; current: boolean; canRestore: boolean; state: string; storageMeasuredAt: string | null }>;
    };
    assert.equal(people.filter((p) => p.current).length, 1);
    assert.equal(people.find((p) => p.current)?.canRestore, false);
    const member = people.find((p) => p.id === person.personId);
    assert.ok(member);
    assert.deepEqual(Object.keys(member).sort(), [
      "canHelpSignIn",
      "canRestore",
      "current",
      "hasPicture",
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
      "storageMeasuredAt",
    ]);
    const value = member.storageMeasuredAt;
    assert.ok(value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value), "storageMeasuredAt must be an ISO timestamp or null");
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
    // An unexpired cutoff shortly after UTC midnight is the previous day in the reader’s time zone.
    const deleteDay = new Date(now * 1000);
    deleteDay.setUTCHours(0, 30, 0, 0);
    deleteDay.setUTCDate(deleteDay.getUTCDate() + 2);
    const deletesAt = deleteDay.getTime() / 1000;
    // Seed the removed state for these synthetic rows, clearing the earlier pause as the removal path does.
    await store.withPeopleWriteFence(["people"], async (tx) => {
      await tx.exec("UPDATE people SET removed_at = ?, paused_at = NULL WHERE person_id IN (?, ?)", [deletesAt - PERSON_REMOVAL_RETENTION_SECONDS, withPassword.personId, noWayIn.personId]);
      await tx.exec("UPDATE people SET removed_at = ? WHERE person_id = ?", [now - PERSON_REMOVAL_RETENTION_SECONDS - 1, expired.personId]);
    });

    const response = await requestPeople(world.asUrl, managementPath, A.sessionCookie);
    assert.equal(response.status, 200);
    const { people } = (await response.json()) as {
      people: Array<{ id: string; state: string; canRestore: boolean; cantRestoreReason?: string; deletesAt?: number; restoreDeadlinePassed?: boolean }>;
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
    assert.equal(ready?.deletesAt, deletesAt);
    assert.equal(blocked?.deletesAt, deletesAt);
    assert.equal(outsideWindow?.deletesAt, now - 1);
    assert.equal(ready?.restoreDeadlinePassed, false);
    assert.equal(blocked?.restoreDeadlinePassed, false);
    assert.equal(outsideWindow?.restoreDeadlinePassed, true);
    assert.equal(people.find((person) => person.state === "active")?.deletesAt, undefined);
    assert.equal(people.find((person) => person.state === "active")?.restoreDeadlinePassed, undefined);

    const ordinary = await requestPeople(world.asUrl, peoplePath, A.sessionCookie);
    assert.equal(ordinary.status, 200);
    assert.doesNotMatch(await ordinary.text(), /cantRestoreReason|no_way_in|deletesAt|restoreDeadlinePassed/);

    const timeZone = "America/Los_Angeles";
    const year = new Intl.DateTimeFormat("en-GB", { year: "numeric", timeZone });
    const date = new Intl.DateTimeFormat("en-GB", {
      day: "numeric", month: "short", timeZone,
      ...(year.format(deleteDay) === year.format(now * 1000) ? {} : { year: "numeric" }),
    }).format(deleteDay).replaceAll(" ", "\u00a0"); // People words keep a day and month on one line with a no-break space.
    const page = await fetch(new URL(peoplePath, world.asUrl), {
      headers: { Accept: "text/html", "Accept-Language": "en-GB", Cookie: `${A.sessionCookie}; dc-time-zone=America%2FLos_Angeles` },
      redirect: "manual",
    });
    assert.equal(page.status, 200);
    const sections = (await page.text()).match(/<section class="hosted-ui-surface">[\s\S]*?<\/section>/g) ?? [];
    const blockedRow = sections.find((section) => section.includes("Former service member"));
    assert.ok(blockedRow);
    assert.ok(blockedRow.includes(`<dd>No way to sign in<p>Their data here is deleted on ${date}. Can’t be brought back: they would have no way to sign in.</p></dd>`));
    assert.doesNotMatch(blockedRow, /<button|<form|Bring back/);
    const readyRow = sections.find((section) => section.includes(`${peoplePath}/${withPassword.personId}/access`));
    assert.ok(readyRow);
    assert.ok(readyRow.includes(">Bring back</button>"));
    assert.ok(readyRow.includes(`<p>Their data here is deleted on ${date}. Until then you can bring them back.</p>`));
    const expiredRow = sections.find((section) => section.includes("Expired removal"));
    assert.ok(expiredRow);
    assert.ok(expiredRow.includes("<p>The time to bring them back has ended. Their data here is waiting to be deleted.</p>"), "past the deadline, not yet deleted: no date, said plainly");
    assert.doesNotMatch(expiredRow, /Their data here is deleted on|<button|<form|Bring back|Can’t be brought back/);
  });
});
