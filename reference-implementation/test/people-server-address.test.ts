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
import { personScopeFromOwnerSession } from "../server/person-scope.ts";
import { readPausedSameWifiAddress } from "../server/reachability/lan-pause.ts";
import { type MountRefAdminContext, mountRefServerAddress } from "../server/routes/ref-admin.ts";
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

test("a paused Same Wi-Fi member gets the reason alone, never the loopback address or host settings", async () => {
  const resource = "http://127.0.0.1:18700/mcp";
  for (const reason of ["no_network", "public_address"] as const) {
    const registered: unknown[] = [];
    const app = {
      get(path: string, ...handlers: unknown[]) {
        assert.equal(path, "/_ref/server-address");
        registered.push(...handlers);
      },
    };
    const context: Pick<MountRefAdminContext, "getMcpResource" | "handleError" | "isServerAdmin" | "ownerPersonScope" | "requireOwnerSession" | "resolveSameWifiPaused"> = {
      getMcpResource: () => resource,
      handleError: (_response, error) => { throw error; },
      isServerAdmin: async (scope) => isLiveAdmin(await createPeopleStore().findBySubject(scope.personId)),
      ownerPersonScope: () => personScopeFromOwnerSession({ ownerSession: { sub: world.people.B.subject } }, undefined),
      requireOwnerSession: () => { /* The existing HTTP cases verify this mounted guard. */ },
      resolveSameWifiPaused: (address) => readPausedSameWifiAddress(address, false, async () => reason),
    };
    mountRefServerAddress(app as unknown as Parameters<typeof mountRefServerAddress>[0], context as MountRefAdminContext);
    assert.equal(registered[0], context.requireOwnerSession);
    let body: unknown;
    const response = {
      headers: new Headers(),
      set(name: string, value: string) { this.headers.set(name, value); },
      json(value: unknown) { body = value; },
    };
    const route = registered[1] as (request: unknown, reply: typeof response) => Promise<void>;
    await route({}, response);
    assert.deepEqual(body, { object: "server_address", same_wifi_paused: reason, you_run_this_server: false });
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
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
