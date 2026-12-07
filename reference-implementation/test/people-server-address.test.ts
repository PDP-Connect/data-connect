// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A member connecting an assistant needs the address of this server. The admin-only deployment report
 * holds it (`mcp_resource`) but refuses a member, so the Connect page told a member to "Check the server
 * address", a job only an admin can do. `/_ref/server-address` answers any signed-in person with that
 * same value and nothing else.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { createPeopleStore, isLiveAdmin, type PersonRecord } from "../server/stores/people-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
  world = await startPeopleWorld();
});

after(async () => world?.close());

test("a member can read the server address; the deployment report still refuses her", async () => {
  const admin = actAs(world, personActor(world, "A"));
  const member = actAs(world, personActor(world, "B"));

  const report = await admin.as("/_ref/deployment");
  assert.equal(report.status, 200);
  const { mcp_resource: adminAddress } = report.body as { mcp_resource: string | null };
  assert.equal(typeof adminAddress, "string", "control: the server has an address");

  assert.equal((await member.as("/_ref/deployment")).status, 403, "control: the report is still an admin's page");

  const asMember = await member.as("/_ref/server-address");
  assert.equal(asMember.status, 200, "a member is told the address");
  assert.match(asMember.headers.get("cache-control") ?? "", /\bno-store\b/);
  const body = asMember.body as Record<string, unknown>;
  assert.deepEqual(
    body,
    { object: "server_address", mcp_resource: adminAddress, you_run_this_server: false },
    "the same address the admin sees, told she does not run the server, and nothing else",
  );

  const asAdmin = await admin.as("/_ref/server-address");
  assert.equal(asAdmin.status, 200);
  assert.deepEqual(asAdmin.body, { ...body, you_run_this_server: true }, "the admin gets the same address and is told she runs it");
});

test("someone not signed in is not told the address", async () => {
  const response = await fetch(new URL("/_ref/server-address", world.asUrl), { headers: { Accept: "application/json" } });
  assert.equal(response.status, 401);
});

test("a paused or removed admin is not told she runs the server", async () => {
  // A paused or removed person's session is refused before the route runs, so the rule is checked on the
  // record the route reads: the real admin, and the same record paused and removed.
  const admin = await createPeopleStore().findBySubject(world.people.A.subject);
  assert.ok(admin?.isAdmin, "control: A is an admin");
  assert.equal(isLiveAdmin(admin), true, "a live admin runs the server");
  const paused: PersonRecord = { ...admin, pausedAt: Date.now() };
  const removed: PersonRecord = { ...admin, removedAt: Date.now() };
  assert.equal(isLiveAdmin(paused), false, "a paused admin does not");
  assert.equal(isLiveAdmin(removed), false, "a removed admin does not");
  assert.equal(isLiveAdmin({ ...admin, isAdmin: false }), false, "a live member does not");
  assert.equal(isLiveAdmin(undefined), false, "someone with no record does not");
});
