// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

const peoplePath = "/owner/people";
const managementPath = `${peoplePath}?view=management`;

function call(origin: string, path: string, cookie: string, body?: object): Promise<Response> {
  return fetch(new URL(path, origin), {
    headers: {
      Accept: "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
    redirect: "manual",
  });
}

test("the management roster has only the targets an admin needs", async () => {
  const world = await startPeopleWorld();
  try {
    const { A, B } = world.people;
    const person = await createPeopleStore().findBySubject(B.subject);
    assert.ok(person);
    assert.equal((await call(world.asUrl, managementPath, "")).status, 401);
    assert.equal((await call(world.asUrl, managementPath, B.sessionCookie)).status, 404);
    const paused = await call(world.asUrl, `${peoplePath}/${person.personId}/access`, A.sessionCookie, {
      action: "pause",
    });
    assert.equal(paused.status, 204);

    const response = await call(world.asUrl, managementPath, A.sessionCookie);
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
      "canRestore",
      "current",
      "id",
      "name",
      "role",
      "signInMethod",
      "signInName",
      "state",
      "storageBytes",
    ]);
    assert.equal(member.current, false);
    assert.equal(member.state, "paused");
    assert.equal(member.canRestore, true);
    const ordinary = await call(world.asUrl, peoplePath, A.sessionCookie);
    assert.equal(ordinary.status, 200);
    const ordinaryBody = await ordinary.text();
    assert.equal(ordinaryBody.includes(person.personId), false);
    assert.equal(ordinaryBody.includes("canRestore"), false);
  } finally {
    await world.close();
  }
});

test("the management roster returns invitation expiry and cancel target without the link", async () => {
  const world = await startPeopleWorld({ soloOwner: true });
  try {
    const { A } = world.people;
    const firstInvite = await call(world.asUrl, `${peoplePath}/first-invite`, A.sessionCookie, { signInName: "owner" });
    assert.equal(firstInvite.status, 200);
    assert.equal(((await firstInvite.json()) as { invitingAllowed: boolean }).invitingAllowed, true);
    const created = await call(world.asUrl, `${peoplePath}/invites`, A.sessionCookie, { name: "Invited member" });
    assert.equal(created.status, 201);
    const invite = (await created.json()) as { id: string; expiresAt: number; link: string };

    const roster = await call(world.asUrl, managementPath, A.sessionCookie);
    assert.equal(roster.status, 200);
    const text = await roster.text();
    const { invites } = JSON.parse(text) as { invites: Array<{ id: string; expiresAt: number }> };
    const [pending] = invites;
    assert.ok(pending);
    assert.equal(pending.id, invite.id);
    assert.equal(pending.expiresAt, invite.expiresAt);
    const secret = new URLSearchParams(new URL(invite.link).hash.slice(1)).get("token");
    assert.ok(secret);
    assert.equal(text.includes(secret), false);
  } finally {
    await world.close();
  }
});
