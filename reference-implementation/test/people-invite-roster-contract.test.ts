// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { startPeopleWorld } from "./helpers/people/world.ts";
import { managementPath, peoplePath, requestPeople } from "./helpers/people/roster-request.ts";

test("the management roster returns invitation expiry and cancel target without the link", async () => {
  const world = await startPeopleWorld({ soloOwner: true });
  try {
    const { A } = world.people;
    const firstInvite = await requestPeople(world.asUrl, `${peoplePath}/first-invite`, A.sessionCookie, { signInName: "owner" });
    assert.equal(firstInvite.status, 200);
    assert.equal(((await firstInvite.json()) as { invitingAllowed: boolean }).invitingAllowed, true);
    // An invitation shows who sent it, so the admin names themself first.
    assert.equal((await requestPeople(world.asUrl, "/owner/me/name", A.sessionCookie, { name: "Ada" })).status, 204);
    const created = await requestPeople(world.asUrl, `${peoplePath}/invites`, A.sessionCookie, { name: "Invited member" });
    assert.equal(created.status, 201);
    const invite = (await created.json()) as { id: string; expiresAt: number; link: string };

    const roster = await requestPeople(world.asUrl, managementPath, A.sessionCookie);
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
