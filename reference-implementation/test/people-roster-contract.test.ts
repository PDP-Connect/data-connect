// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";
import { managementPath, peoplePath, requestPeople } from "./helpers/people/roster-request.ts";

test("the management roster has only the targets an admin needs", async () => {
  const world = await startPeopleWorld();
  try {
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
  } finally {
    await world.close();
  }
});
